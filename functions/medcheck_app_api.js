// MedCheck app API — HTTPS Cloud Functions used by the Flutter app.
//
// NOT deployed from this repo. To deploy (owner):
//   1. Copy this file into D:\MC_Admin\functions\.
//   2. In D:\MC_Admin\functions\index.js, AFTER `admin.initializeApp();`, add:
//        Object.assign(exports, require("./medcheck_app_api"));
//   3. Add the Agora token library:  cd D:\MC_Admin\functions && npm install agora-token
//   4. Set the secrets (use a NEW Anthropic key, then revoke the keys that are
//      hard-coded in the MAUI APK once MAUI no longer needs them; the Agora
//      values are the project's App ID and App Certificate from the Agora
//      console — MAUI has the same ones in Services/AgoraService.cs):
//        firebase functions:secrets:set ANTHROPIC_API_KEY
//        firebase functions:secrets:set AGORA_APP_ID
//        firebase functions:secrets:set AGORA_APP_CERTIFICATE
//   5. firebase deploy --only functions:claudeProxy,functions:agoraToken,functions:sendPush
//
// Every endpoint requires `Authorization: Bearer <Firebase ID token>` of a
// signed-in, non-anonymous user. The functions only READ the database
// (agoraToken checks the caller belongs to the call's room); nothing is
// written.

const { onRequest } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");

const ANTHROPIC_API_KEY = defineSecret("ANTHROPIC_API_KEY");
const AGORA_APP_ID = defineSecret("AGORA_APP_ID");
const AGORA_APP_CERTIFICATE = defineSecret("AGORA_APP_CERTIFICATE");

// The models the MAUI app uses (AiChatPage, DrugInteractionPage,
// PillExtractorService, PillIdentificationPopup). Anything else is refused.
const ALLOWED_MODELS = new Set(["claude-sonnet-4-6", "claude-haiku-4-5-20251001"]);
const MAX_TOKENS_CAP = 4000;
const MAX_BODY_BYTES = 8 * 1024 * 1024; // photos are sent as base64

async function verifyCaller(req, res) {
  const header = req.get("Authorization") || "";
  const match = header.match(/^Bearer (.+)$/);
  if (!match) {
    res.status(401).json({ error: "Missing ID token." });
    return null;
  }
  try {
    const decoded = await admin.auth().verifyIdToken(match[1]);
    if (decoded.firebase && decoded.firebase.sign_in_provider === "anonymous") {
      res.status(403).json({ error: "Anonymous users can't use this endpoint." });
      return null;
    }
    return decoded;
  } catch (e) {
    res.status(401).json({ error: "Invalid ID token." });
    return null;
  }
}

// POST { model, max_tokens, system?, messages, temperature? }
// → the Anthropic Messages API response, with its status code.
exports.claudeProxy = onRequest(
  { secrets: [ANTHROPIC_API_KEY], timeoutSeconds: 90, memory: "512MiB", cors: false },
  async (req, res) => {
    if (req.method !== "POST") {
      res.status(405).json({ error: "POST only." });
      return;
    }
    const caller = await verifyCaller(req, res);
    if (!caller) return;

    const raw = req.rawBody ? req.rawBody.length : 0;
    if (raw > MAX_BODY_BYTES) {
      res.status(413).json({ error: "Request too large." });
      return;
    }

    const body = req.body || {};
    if (!ALLOWED_MODELS.has(body.model)) {
      res.status(400).json({ error: "Model not allowed." });
      return;
    }
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      res.status(400).json({ error: "messages is required." });
      return;
    }
    const maxTokens = Math.min(Number(body.max_tokens) || 1024, MAX_TOKENS_CAP);

    const payload = { model: body.model, max_tokens: maxTokens, messages: body.messages };
    if (typeof body.system === "string") payload.system = body.system;
    if (typeof body.temperature === "number") payload.temperature = body.temperature;

    try {
      const upstream = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": ANTHROPIC_API_KEY.value(),
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify(payload),
      });
      const text = await upstream.text();
      res.status(upstream.status).type("application/json").send(text);
    } catch (e) {
      res.status(502).json({ error: "Could not reach the AI service." });
    }
  },
);

// POST { channel, uid } → { appId, token }
//
// An Agora RTC token for a call, like MAUI's AgoraService.GenerateToken
// (RtcTokenBuilder2.BuildTokenWithUid, 24-hour expiry, publisher), but built
// here so the App Certificate never ships in the app. The caller must belong
// to the channel: a chat room (`chatRooms/{channel}/participants/{uid}` is
// true, the room id MAUI uses for calls) or a consultation chat
// (`consultationChats/{channel}` with the caller as patientId or doctorId).
exports.agoraToken = onRequest(
  { secrets: [AGORA_APP_ID, AGORA_APP_CERTIFICATE], timeoutSeconds: 30, cors: false },
  async (req, res) => {
    if (req.method !== "POST") {
      res.status(405).json({ error: "POST only." });
      return;
    }
    const caller = await verifyCaller(req, res);
    if (!caller) return;

    const body = req.body || {};
    const channel = typeof body.channel === "string" ? body.channel : "";
    const uid = Number(body.uid);
    if (!/^[A-Za-z0-9_\-]{1,64}$/.test(channel) || !Number.isInteger(uid) || uid < 0 || uid > 0xffffffff) {
      res.status(400).json({ error: "channel and uid are required." });
      return;
    }

    const db = admin.database();
    const [participant, consult] = await Promise.all([
      db.ref(`chatRooms/${channel}/participants/${caller.uid}`).get(),
      db.ref(`consultationChats/${channel}`).get(),
    ]);
    const c = consult.val();
    const allowed = participant.val() === true || (c && (c.patientId === caller.uid || c.doctorId === caller.uid));
    if (!allowed) {
      res.status(403).json({ error: "Not a participant of this call." });
      return;
    }

    const { RtcTokenBuilder, RtcRole } = require("agora-token");
    const expire = 24 * 60 * 60;
    const token = RtcTokenBuilder.buildTokenWithUid(
      AGORA_APP_ID.value(),
      AGORA_APP_CERTIFICATE.value(),
      channel,
      uid,
      RtcRole.PUBLISHER,
      expire,
      expire,
    );
    res.json({ appId: AGORA_APP_ID.value(), token });
  },
);

// ─── sendPush ────────────────────────────────────────────────────────────────
// Sends the push notifications MAUI sends itself with the bundled service
// account (MAUI Services/FcmNotificationService.cs), so the Flutter app needs
// no service-account key. Same FCM v1 payloads as MAUI, so a phone running
// either app shows them.
//
// POST { to: "caregivers", patientId, title, body, excludeCaregiverId? }
//   → every {patientId}/caregivers/{id} (except the patient and the excluded
//     one) whose caregiverNotificationsEnabled isn't false and who has an
//     fcmToken. MAUI SendNotificationToCaregiverAsync.
// POST { to: "doctors", patientId, title, body }
//   → every {patientId}/doctors/{id} with an fcmToken. MAUI SendNotificationToDoctorAsync.
// POST { to: "user", receiverId, title, body }            (notification message)
// POST { to: "user", receiverId, data: { type, ... } }    (data-only message)
//   → {receiverId}/fcmToken. data.type must be one of MAUI's data-only types.
//
// Who may send: for "caregivers"/"doctors" the caller must be the patient or
// one of the patient's linked caregivers/doctors. For "user" the caller and
// receiver must be linked (doctors/caregivers/linkedPatients, either side), or
// share the chat room / consultation named in data.roomId, data.chatId or
// data.requestId. Nothing is written to the database.
const DATA_TYPES = new Set(["new_message", "incoming_call", "consult_request", "consult_decision", "medication_reminder"]);

function clip(v, max) {
  return typeof v === "string" ? v.slice(0, max) : "";
}

async function isLinked(db, a, b) {
  if (!a || !b || a === b) return false;
  const paths = [];
  for (const node of ["doctors", "caregivers", "linkedPatients"]) {
    paths.push(`${a}/${node}/${b}`, `${b}/${node}/${a}`);
  }
  const snaps = await Promise.all(paths.map((p) => db.ref(p).get()));
  return snaps.some((s) => s.exists());
}

async function sharesRoom(db, caller, receiver, data) {
  const checks = [];
  const room = clip(data.roomId, 128);
  const chat = clip(data.chatId, 128);
  const request = clip(data.requestId, 128);
  const pair = (v) => v && ((v.patientId === caller && v.doctorId === receiver) || (v.doctorId === caller && v.patientId === receiver));
  for (const id of [room, chat]) {
    if (!/^[A-Za-z0-9_\-]{1,128}$/.test(id)) continue;
    checks.push(Promise.all([
      db.ref(`chatRooms/${id}/participants/${caller}`).get(),
      db.ref(`chatRooms/${id}/participants/${receiver}`).get(),
    ]).then(([a, b]) => a.val() === true && b.val() === true));
    checks.push(db.ref(`consultationChats/${id}`).get().then((s) => pair(s.val())));
  }
  if (/^[A-Za-z0-9_\-]{1,128}$/.test(request)) {
    checks.push(db.ref(`consultationRequests/${request}`).get().then((s) => pair(s.val())));
  }
  const results = await Promise.all(checks);
  return results.some(Boolean);
}

async function tokenOf(db, uid) {
  const s = await db.ref(`${uid}/fcmToken`).get();
  const t = s.val();
  return typeof t === "string" && t.trim() !== "" ? t.trim() : null;
}

// MAUI SendFcmMessageAsync: notification + android high priority, channel medication_reminder.
function notificationMessage(token, title, body) {
  return {
    token,
    notification: { title, body },
    android: { priority: "high", notification: { channelId: "medication_reminder", sound: "default" } },
  };
}

// MAUI's data-only sends (calls, messages, consultations, reminders).
function dataMessage(token, data) {
  const out = {};
  for (const [k, v] of Object.entries(data)) {
    if (/^[A-Za-z0-9_]{1,40}$/.test(k)) out[k] = clip(String(v ?? ""), 1000);
  }
  return { token, data: out, android: { priority: "high" } };
}

exports.sendPush = onRequest({ timeoutSeconds: 30, cors: false }, async (req, res) => {
  if (req.method !== "POST") {
    res.status(405).json({ error: "POST only." });
    return;
  }
  const caller = await verifyCaller(req, res);
  if (!caller) return;

  const db = admin.database();
  const body = req.body || {};
  const to = body.to;
  const title = clip(body.title, 200);
  const text = clip(body.body, 1000);
  const messages = [];

  if (to === "caregivers" || to === "doctors") {
    const patientId = clip(body.patientId, 128);
    if (!/^[A-Za-z0-9_\-]{1,128}$/.test(patientId) || !title) {
      res.status(400).json({ error: "patientId and title are required." });
      return;
    }
    const allowed = caller.uid === patientId || (await isLinked(db, patientId, caller.uid));
    if (!allowed) {
      res.status(403).json({ error: "Not linked to this patient." });
      return;
    }
    const node = (await db.ref(`${patientId}/${to}`).get()).val() || {};
    const exclude = clip(body.excludeCaregiverId, 128);
    for (const id of Object.keys(node)) {
      if (id === patientId || (to === "caregivers" && exclude && id === exclude)) continue;
      if (to === "caregivers") {
        const pref = (await db.ref(`${id}/caregiverNotificationsEnabled`).get()).val();
        if (pref === false || pref === "false") continue;
      }
      const token = await tokenOf(db, id);
      if (token) messages.push(notificationMessage(token, title, text));
    }
  } else if (to === "user") {
    const receiverId = clip(body.receiverId, 128);
    const data = body.data && typeof body.data === "object" ? body.data : null;
    if (!/^[A-Za-z0-9_\-]{1,128}$/.test(receiverId) || (!data && !title)) {
      res.status(400).json({ error: "receiverId and a title or data are required." });
      return;
    }
    if (data && !DATA_TYPES.has(data.type)) {
      res.status(400).json({ error: "Unknown data type." });
      return;
    }
    const allowed = (await isLinked(db, caller.uid, receiverId)) ||
      (data !== null && (await sharesRoom(db, caller.uid, receiverId, data)));
    if (!allowed) {
      res.status(403).json({ error: "Not linked to this user." });
      return;
    }
    const token = await tokenOf(db, receiverId);
    if (token) messages.push(data ? dataMessage(token, data) : notificationMessage(token, title, text));
  } else {
    res.status(400).json({ error: "to must be caregivers, doctors or user." });
    return;
  }

  let sent = 0;
  let failed = 0;
  for (const m of messages) {
    try {
      await admin.messaging().send(m);
      sent++;
    } catch (e) {
      failed++; // stale tokens are normal (the other phone logged out or reinstalled)
    }
  }
  res.json({ sent, failed, recipients: messages.length });
});
