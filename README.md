# MedCheck Admin — Setup

Plain HTML/CSS/JS, no build step. Talks directly to your existing Firebase project (`medcheckdata`) using the Firebase Web SDK, loaded from a CDN — nothing to `npm install`.

## 1. Register a Web app in Firebase Console

Your Android app's `google-services.json` config **will not work here** — it's a different SDK config shape. You need a separate Web app registration in the same project:

1. Firebase Console → gear icon → **Project settings** → **General** tab
2. Scroll to "Your apps" → click the **`</>`** (Web) icon
3. Name it something like `MedCheck Admin` → **Register app**
4. Copy the `firebaseConfig` object it shows you
5. Paste those exact values into `js/firebase-init.js`, replacing the `PASTE_YOUR_...` placeholders

## 2. Create your first admin account

There's no self-registration for admins on purpose — only you should be able to create one.

1. Firebase Console → **Authentication** → **Users** tab → **Add user**
2. Enter an email + password for yourself (this becomes your admin login)
3. Copy the **User UID** it generates
4. Firebase Console → **Realtime Database** → go to the root of your database
5. Manually add: `admins/<paste-the-uid-here> = true` (boolean `true`, not the string `"true"`)

Repeat step 1–5 for each additional admin/panelist account you want to grant access to.

## 3. Add the security rules

**Don't skip this.** Right now nothing in your database rules stops a doctor from writing `verificationStatus: "Verified"` to their own record directly. See the message alongside this file for the exact rule snippet to merge into your existing `database.rules.json` — I need to see your current rules first before giving you the final version, so this repo doesn't include a rules file yet.

## 4. One small addition needed in the mobile app

Doctor registration currently doesn't store a submission timestamp, so this dashboard can't sort "oldest pending first." Add one field to the profile object in `DoctorRegisterPage.xaml.cs` (in the `profile` object built during `OnRegisterClicked`, alongside the other fields):

```csharp
var profile = new
{
    firstName,
    middleName,
    lastName,
    name = fullName,
    email,
    phone = fullPhone,
    role = "doctor",
    licenseNumber = license,
    specialization = specializationString,
    registeredAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()   // ← add this line
};
```

Existing doctor accounts registered before this change will just show "Date unknown" and sort to the top — harmless, not worth backfilling manually.

## 5. Run it locally to test

No server needed — any static file server works, e.g. with Python already on most machines:

```bash
cd medcheck-admin
python -m http.server 8080
```

Then open `http://localhost:8080` in your browser.

## 6. Deploy

### Admin website — GitHub Pages
The live dashboard is served by GitHub Pages from the `main` branch of this repo (`https://richarles-cabigas.github.io/medcheck-admin/`). To publish changes, commit and push to `main`; Pages updates within a minute or two (hard-refresh with Ctrl+F5). When `js/dashboard.js` changes, also raise the `?v=` number on its `<script>` tag in `dashboard.html`, so browsers load the new script instead of a cached one.

Everything in the repo is public on that site, so never commit secrets or backup copies (`*.bak*` is in `.gitignore`).

### Cloud Functions — Firebase
Functions live in two folders that deploy to the same Firebase project (`medcheckdata`):

| Folder | Functions |
|---|---|
| `functions/` (this repo) | `onDeactivationApproved`, `onDoctorAccountRestricted`, `claudeProxy`, `agoraToken`, `sendPush` |
| separate `medcheck-functions` project | `onVerificationStatusChange`, `onAccountStatusChange` (doctor status emails) |

> ⚠️ **Always deploy functions by name.** Both folders use the same codebase name, so a plain `firebase deploy --only functions` will offer to delete the other folder's functions. Answer **N** to any delete prompt.

```bash
firebase deploy --only functions:onDeactivationApproved,functions:onDoctorAccountRestricted
```

Emails are sent through Gmail using the `GMAIL_APP_PASSWORD` Firebase secret.

## 7. Account management rules

| Action | Where | Rules |
|---|---|---|
| **Approve / reject verification** | Verification | Approval requires the PRC license expiry date. Rejection requires a reason (shown to the doctor). |
| **Suspend** | Doctor review panel | Requires a meaningful reason: 20–500 characters, at least 4 real words, no placeholders like "test" or "asdf". The form only shows **Cancel** and **Confirm suspension**. The doctor is signed out on every device (`onDoctorAccountRestricted` revokes their sessions) and sees a popup with the reason and admin contact email. |
| **Request license renewal** | Doctor review panel | Same reason rules as suspension; the doctor is routed to re-upload their license. |
| **Deactivation — doctor-initiated** | Deactivation Requests | The doctor submits a request with a reason and an optional return date; an admin must approve or deny it. Optional return date (max 90 days) lets the doctor reactivate themselves. |
| **Deactivation — admin-initiated** | Doctor review panel → *Deactivate account (admin-initiated)* | The admin deactivates the account directly and must give a reason. For cases where the doctor can't access the app or request it themselves. Separate from suspension. |
| **Linked-patient rule (both deactivation types)** | — | **A doctor with linked patients can't be deactivated.** Approve / Confirm is blocked, the reason is shown, and linked patients are checked again at the moment of saving. For doctor requests, a denial note is pre-filled. |
| **Deny a deactivation request** | Deactivation Requests | Requires a denial reason (at least 15 characters, 3 words). Deny is two-step: the admin reviews the reason, then clicks **Confirm denial**. The doctor is emailed the reason, and the log records the admin, denial reason, the doctor's original reason, date/time and the account. |
| **Reactivate** | Doctor review panel | Restores the account to Active. |

Every action above is recorded in **Activity Logs** with the admin, affected doctor, reason, timestamp and the status change (e.g. `Suspended → Active`). Deactivation entries also record who initiated it (doctor or admin), the reviewing admin, when it was requested, the return date and any admin note.

The doctor is emailed whenever the account is deactivated: doctor-initiated approvals say "your request was approved"; admin-initiated deactivations say the admin team deactivated the account and include the reason.

Doctor emails greet the doctor as "Dr. <name>" exactly once. Stored names already include "Dr.", so templates must use the name formatter instead of adding another "Dr.".

## 8. Known gaps

- **Database security rules** aren't kept in this repo; they live only in the Firebase console. They should block suspended doctors from writing data and stop doctors from changing their own `verificationStatus` / `accountStatus`.
- The two Cloud Functions folders should eventually be merged into one to remove the delete-on-deploy risk.
