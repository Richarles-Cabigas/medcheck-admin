const { onValueWritten } = require("firebase-functions/v2/database");
const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");
const nodemailer = require("nodemailer");

admin.initializeApp();
Object.assign(exports, require("./medcheck_app_api"));

const GMAIL_APP_PASSWORD = defineSecret("GMAIL_APP_PASSWORD");

const FROM_EMAIL = "medchecksupport@gmail.com";
const FROM_NAME = "MedCheck";

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Some doctor profiles store the name with the title already ("Dr. Juan Cruz"),
// others without ("Juan Cruz"). Strip any leading "Dr"/"Dr." (repeated, any
// case) and add exactly one, so the greeting never reads "Dr. Dr. ...".
function formatDoctorName(name) {
  const bare = String(name || "")
    .trim()
    .replace(/^(?:dr\.\s*|dr\s+)+/i, "")
    .trim();
  return bare ? `Dr. ${bare}` : "Doctor";
}

function buildTransport() {
  return nodemailer.createTransport({
    service: "gmail",
    auth: {
      user: FROM_EMAIL,
      pass: GMAIL_APP_PASSWORD.value(),
    },
  });
}

exports.onDeactivationApproved = onValueWritten(
  {
    ref: "/{uid}/deactivationRequest/status",
    secrets: [GMAIL_APP_PASSWORD],
  },
  async (event) => {
    const before = event.data.before.val();
    const after = event.data.after.val();

    // Fire only on a transition INTO "Approved" or "Denied"
    if ((after !== "Approved" && after !== "Denied") || before === after) {
      return;
    }

    const uid = event.params.uid;
    const doctorSnap = await admin.database().ref(`/${uid}`).once("value");
    const doctor = doctorSnap.val();

    if (!doctor || !doctor.email) {
      console.error(`No doctor/email found for uid ${uid}`);
      return;
    }

    if (after === "Denied") {
      const denialReason =
        doctor.deactivationRequest?.adminNote || "No reason was provided.";
      const deniedHtml = `
      <div style="font-family:Arial,sans-serif;color:#0f172a;max-width:520px;margin:0 auto;">
        <h2 style="margin:0 0 12px;">Deactivation request not approved</h2>
        <p>Hi ${escapeHtml(formatDoctorName(doctor.name))},</p>
        <p>Your request to deactivate your MedCheck account was reviewed and <strong>could not be approved</strong>. Your account remains active.</p>
        <p><strong>Reason from the admin team:</strong><br>${escapeHtml(denialReason)}</p>
        <p>Once the issue above is resolved, you can submit a new deactivation request from the app. Contact medchecksupport@gmail.com if you have questions.</p>
        <p style="margin-top:24px;color:#64748b;font-size:13px;">— The MedCheck Team</p>
      </div>
    `;
      try {
        await buildTransport().sendMail({
          from: `"${FROM_NAME}" <${FROM_EMAIL}>`,
          to: doctor.email,
          subject: "Your MedCheck deactivation request was not approved",
          html: deniedHtml,
        });
      } catch (err) {
        console.error("Gmail send error:", err);
      }
      return;
    }

    const returnDateMs = doctor.deactivationRequest?.returnDate || null;
    const adminNote = doctor.deactivationRequest?.adminNote || null;
    // "admin" = an admin deactivated the account directly (the doctor never
    // asked); anything else = the doctor's own request was approved.
    const adminInitiated = doctor.deactivationRequest?.initiatedBy === "admin";
    const adminReason = doctor.deactivationRequest?.reason || null;

    const returnLine = returnDateMs
      ? `Your account will reactivate automatically on ${new Date(returnDateMs).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" })}. You don't need to do anything — just sign back in on or after that date.`
      : `Your account will stay deactivated until an admin reactivates it. Contact medchecksupport@gmail.com whenever you're ready to return.`;

    const noteBlock = adminNote
      ? `<p style="margin:16px 0 0;"><strong>Note from the admin team:</strong><br>${escapeHtml(adminNote)}</p>`
      : "";

    const heading = adminInitiated ? "Account deactivated" : "Deactivation approved";
    const intro = adminInitiated
      ? "Your MedCheck account has been deactivated by the MedCheck admin team."
      : "Your request to deactivate your MedCheck account has been approved.";
    const reasonBlock = adminInitiated && adminReason
      ? `<p><strong>Reason:</strong><br>${escapeHtml(adminReason)}</p>`
      : "";
    const subject = adminInitiated
      ? "Your MedCheck account has been deactivated"
      : "Your MedCheck account deactivation was approved";

    const html = `
      <div style="font-family:Arial,sans-serif;color:#0f172a;max-width:520px;margin:0 auto;">
        <h2 style="margin:0 0 12px;">${heading}</h2>
        <p>Hi ${escapeHtml(formatDoctorName(doctor.name))},</p>
        <p>${intro}</p>
        ${reasonBlock}
        <p>${returnLine}</p>
        ${noteBlock}
        <p style="margin-top:24px;color:#64748b;font-size:13px;">— The MedCheck Team</p>
      </div>
    `;

    try {
      const transport = buildTransport();
      await transport.sendMail({
        from: `"${FROM_NAME}" <${FROM_EMAIL}>`,
        to: doctor.email,
        subject,
        html,
      });
    } catch (err) {
      console.error("Gmail send error:", err);
    }
  },
);

// When an admin suspends (or deactivates) a doctor, end every existing
// session server-side: revoking refresh tokens stops the app from minting new
// ID tokens, so a signed-in device loses access within the ID token's
// lifetime (≤ 1 hour) even if the app never notices the status change.
// The mobile app should also watch accountStatus / sessionsRevokedAt to sign
// the doctor out immediately and show the "account suspended" popup.
// The auth user is NOT disabled — the app still needs to sign in to read
// accountStatus and show that popup with the admin contact email.
const RESTRICTED_STATUSES = new Set(["Suspended", "Deactivated"]);

exports.onDoctorAccountRestricted = onValueWritten(
  { ref: "/{uid}/accountStatus" },
  async (event) => {
    const before = event.data.before.val();
    const after = event.data.after.val();
    if (!RESTRICTED_STATUSES.has(after) || before === after) return;

    const uid = event.params.uid;
    try {
      await admin.auth().revokeRefreshTokens(uid);
      const user = await admin.auth().getUser(uid);
      const revokedAtMs = new Date(user.tokensValidAfterTime).getTime();
      await admin.database().ref(`/${uid}`).update({
        sessionsRevokedAt: revokedAtMs || Date.now(),
      });
      console.log(`Revoked sessions for ${uid} (${before || "—"} → ${after})`);
    } catch (err) {
      if (err.code === "auth/user-not-found") {
        console.warn(`accountStatus changed for ${uid}, but no auth user exists`);
        return;
      }
      console.error(`Couldn't revoke sessions for ${uid}:`, err);
      throw err; // let the platform retry if retries are enabled
    }
  },
);

// A verified doctor's credential update ({uid}/credentialUpdate) was approved
// or rejected in the Admin Portal: email the doctor the decision. The doctor
// stays verified either way.
exports.onCredentialUpdateDecision = onValueWritten(
  {
    ref: "/{uid}/credentialUpdate/status",
    secrets: [GMAIL_APP_PASSWORD],
  },
  async (event) => {
    const before = event.data.before.val();
    const after = event.data.after.val();
    if ((after !== "Approved" && after !== "Rejected") || before === after) {
      return;
    }

    const uid = event.params.uid;
    const doctor = (await admin.database().ref(`/${uid}`).once("value")).val();
    if (!doctor || !doctor.email) {
      console.error(`No doctor/email found for uid ${uid}`);
      return;
    }
    const name = escapeHtml(formatDoctorName(doctor.name));

    const html =
      after === "Approved"
        ? `
      <div style="font-family:Arial,sans-serif;color:#0f172a;max-width:520px;margin:0 auto;">
        <h2 style="margin:0 0 12px;">Credential update approved</h2>
        <p>Hi ${name},</p>
        <p>Your credential update was reviewed and <strong>approved</strong>. Your MedCheck profile now shows the new details, and your account stays verified.</p>
        <p>Contact medchecksupport@gmail.com if you have questions.</p>
        <p style="margin-top:24px;color:#64748b;font-size:13px;">— The MedCheck Team</p>
      </div>`
        : `
      <div style="font-family:Arial,sans-serif;color:#0f172a;max-width:520px;margin:0 auto;">
        <h2 style="margin:0 0 12px;">Credential update not approved</h2>
        <p>Hi ${name},</p>
        <p>Your credential update was reviewed and <strong>could not be approved</strong>. Your account stays verified with your current details.</p>
        <p><strong>Reason from the admin team:</strong><br>${escapeHtml(doctor.credentialUpdate?.reason || "No reason was provided.")}</p>
        <p>You can send a corrected update from your profile in the app. Contact medchecksupport@gmail.com if you have questions.</p>
        <p style="margin-top:24px;color:#64748b;font-size:13px;">— The MedCheck Team</p>
      </div>`;

    try {
      await buildTransport().sendMail({
        from: `"${FROM_NAME}" <${FROM_EMAIL}>`,
        to: doctor.email,
        subject:
          after === "Approved"
            ? "Your MedCheck credential update was approved"
            : "Your MedCheck credential update was not approved",
        html,
      });
    } catch (err) {
      console.error("Gmail send error:", err);
    }
  },
);
