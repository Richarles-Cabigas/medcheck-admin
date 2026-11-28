const { onValueWritten } = require("firebase-functions/v2/database");
const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");
const nodemailer = require("nodemailer");

admin.initializeApp();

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

    // Only fire when status transitions INTO "Approved"
    if (after !== "Approved" || before === "Approved") {
      return;
    }

    const uid = event.params.uid;
    const doctorSnap = await admin.database().ref(`/${uid}`).once("value");
    const doctor = doctorSnap.val();

    if (!doctor || !doctor.email) {
      console.error(`No doctor/email found for uid ${uid}`);
      return;
    }

    const returnDateMs = doctor.deactivationRequest?.returnDate || null;
    const adminNote = doctor.deactivationRequest?.adminNote || null;

    const returnLine = returnDateMs
      ? `Your account will reactivate automatically on ${new Date(returnDateMs).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" })}. You don't need to do anything — just sign back in on or after that date.`
      : `Your account will stay deactivated until an admin reactivates it. Contact medchecksupport@gmail.com whenever you're ready to return.`;

    const noteBlock = adminNote
      ? `<p style="margin:16px 0 0;"><strong>Note from the admin team:</strong><br>${escapeHtml(adminNote)}</p>`
      : "";

    const html = `
      <div style="font-family:Arial,sans-serif;color:#0f172a;max-width:520px;margin:0 auto;">
        <h2 style="margin:0 0 12px;">Deactivation approved</h2>
        <p>Hi Dr. ${escapeHtml(doctor.name || "")},</p>
        <p>Your request to deactivate your MedCheck account has been approved.</p>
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
        subject: "Your MedCheck account deactivation was approved",
        html,
      });
    } catch (err) {
      console.error("Gmail send error:", err);
    }
  },
);
