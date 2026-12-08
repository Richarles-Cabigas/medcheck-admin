import { initializeApp } from "https://www.gstatic.com/firebasejs/10.13.0/firebase-app.js";
import {
  getAuth,
  onAuthStateChanged,
  signOut,
} from "https://www.gstatic.com/firebasejs/10.13.0/firebase-auth.js";
import {
  getDatabase,
  ref,
  get,
  query,
  orderByChild,
  equalTo,
  onValue,
  update,
  set,
  push,
  serverTimestamp,
} from "https://www.gstatic.com/firebasejs/10.13.0/firebase-database.js";
import { firebaseConfig } from "./firebase-init.js";

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getDatabase(app);

let currentAdminUid = null;
let currentAdminEmail = null;
let allDoctors = []; // raw list, refreshed live from Firebase
let activeStatusTab = "Pending";
let verifySearchTerm = "";
let activeSpecTab = "All";
let doctorsSearchTerm = "";
let activeRenewalTab = "awaiting-upload";
let renewalsSearchTerm = "";
let activeReviewUid = null;
let activeDeactivationUid = null;
let activeReasonAction = null; // null | "reject" | "suspend" | "move-pending"

let activeDocs = [];
let activeDocIndex = 0;

// ── Avatar styling ───────────────────────────────────────────────────
const AVATAR_PALETTE = [
  { bg: "#dcfce7", fg: "#15803d" }, // green
  { bg: "#dbeafe", fg: "#1d4ed8" }, // blue
  { bg: "#ede9fe", fg: "#6d28d9" }, // purple
  { bg: "#fef3c7", fg: "#b45309" }, // amber
  { bg: "#fce7f3", fg: "#be185d" }, // pink
];

// Display-only relabeling — the stored verificationStatus value stays
// "Rejected" (data-status attributes, CSS classes, and the MAUI app all
// key off that string). Only what a human reads changes.
const STATUS_DISPLAY_LABELS = { Rejected: "Verification Unsuccessful" };
function displayLabel(status) {
  return STATUS_DISPLAY_LABELS[status] || status;
}
// Expiry status for a Verified doctor's PRC license.
// null = no date on file / not applicable (e.g. not yet Verified).
function getLicenseExpiryStatus(d) {
  if (d.verificationStatus !== "Verified" || !d.licenseExpiryDate) return null;
  const daysLeft = Math.ceil((d.licenseExpiryDate - Date.now()) / 86400000);
  const dateStr = new Date(d.licenseExpiryDate).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  if (daysLeft < 0)
    return {
      label: `License expired ${dateStr}`,
      cls: "expired",
      daysLeft,
      dateStr,
    };
  if (daysLeft <= 30)
    return {
      label: `Expires ${dateStr} (${daysLeft}d)`,
      cls: "expiring-soon",
      daysLeft,
      dateStr,
    };
  return null;
}

function getInitials(name) {
  const cleaned = (name || "").replace(/^dr\.?\s+/i, "").trim();
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "??";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

function getAvatarColor(seed) {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return AVATAR_PALETTE[hash % AVATAR_PALETTE.length];
}

// ── Specialization helpers ───────────────────────────────────────────
function getSpecializationTokens(specializationStr) {
  if (!specializationStr || specializationStr === "—") return [];
  return specializationStr
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function buildSpecializationList(doctors) {
  const seen = new Map(); // lowercase key -> original casing (first seen)
  doctors.forEach((d) => {
    getSpecializationTokens(d.specialization).forEach((token) => {
      const key = token.toLowerCase();
      if (!seen.has(key)) seen.set(key, token);
    });
  });
  return Array.from(seen.values()).sort((a, b) => a.localeCompare(b));
}

function doctorMatchesSpec(d, spec) {
  if (spec === "All") return true;
  return getSpecializationTokens(d.specialization).some(
    (t) => t.toLowerCase() === spec.toLowerCase(),
  );
}

// ── DOM refs ─────────────────────────────────────────────────────────
const accountLabel = document.getElementById("account-label");
const logoutBtn = document.getElementById("logout-btn");

const navItems = document.querySelectorAll(".nav-item");
const viewVerification = document.getElementById("view-verification");
const viewDoctors = document.getElementById("view-doctors");
const viewRenewals = document.getElementById("view-renewals");
const renewalStatusTabButtons = document.querySelectorAll(
  "#renewal-status-tabs .tab",
);
const renewalsSearchInput = document.getElementById("renewals-search-input");
const renewalsTableBody = document.getElementById("renewals-table-body");

const statusTabButtons = document.querySelectorAll("#status-tabs .tab");
const verifySearchInput = document.getElementById("verify-search-input");
const verificationTableBody = document.getElementById(
  "verification-table-body",
);
const loadingRow = document.getElementById("loading-row");

const specializationSelect = document.getElementById("specialization-select");
const doctorsSearchInput = document.getElementById("doctors-search-input");
const doctorsTableBody = document.getElementById("doctors-table-body");

const overlay = document.getElementById("overlay");
const reviewPanel = document.getElementById("review-panel");
const reviewCloseBtn = document.getElementById("review-close");
const reviewNameEl = document.getElementById("review-name");
const claimName = document.getElementById("claim-name");
const claimTitle = document.getElementById("claim-title");
const claimLicense = document.getElementById("claim-license");
const claimExperience = document.getElementById("claim-experience");
const claimClinic = document.getElementById("claim-clinic");
const claimSpecialization = document.getElementById("claim-specialization");
const claimPhone = document.getElementById("claim-phone");
const claimEmail = document.getElementById("claim-email");
const docGrid = document.getElementById("doc-grid");
const lightboxClose = document.getElementById("lightbox-close");
const lightboxPrev = document.getElementById("lightbox-prev");
const lightboxNext = document.getElementById("lightbox-next");
const lightboxCaption = document.getElementById("lightbox-caption");
const decisionHistory = document.getElementById("decision-history");

// Shared reason step — reused by Reject / Suspend / Move to Pending so we
// don't triplicate the same textarea + confirm/cancel markup three times.
const actionReasonField = document.getElementById("action-reason-field");
const actionReasonLabel = document.getElementById("action-reason-label");
const actionReasonInput = document.getElementById("action-reason-input");
const btnConfirmAction = document.getElementById("btn-confirm-action");
const btnCancelAction = document.getElementById("btn-cancel-action");

const btnApprove = document.getElementById("btn-approve");
const btnReject = document.getElementById("btn-reject");
const btnRequestRenewal = document.getElementById("btn-request-renewal");
const btnSuspend = document.getElementById("btn-suspend");
const btnReactivate = document.getElementById("btn-reactivate");

const btnDeactivate = document.getElementById("btn-deactivate");

const approveConfirmModal = document.getElementById("approve-confirm-modal");
const approveCancelBtn = document.getElementById("approve-cancel-btn");
const approveConfirmBtn = document.getElementById("approve-confirm-btn");
const approveExpiryInput = document.getElementById("approve-expiry-input");
const approveModalTitle = document.getElementById("approve-modal-title");
const approveModalText = document.getElementById("approve-modal-text");
const approveExpiryLabel = document.getElementById("approve-expiry-label");
const btnApproveRenewal = document.getElementById("btn-approve-renewal");
const btnApproveUpdate = document.getElementById("btn-approve-update");
const btnRejectUpdate = document.getElementById("btn-reject-update");
const viewUpdates = document.getElementById("view-updates");
const updatesSearchInput = document.getElementById("updates-search-input");
const updatesTableBody = document.getElementById("updates-table-body");
const claimLabel = document.getElementById("claim-label");
const documentsLabel = document.getElementById("documents-label");
let updatesSearchTerm = "";
const btnRejectRenewal = document.getElementById("btn-reject-renewal");

// The approve dialog is shared: "verify" approves a Pending application,
// "renewal" approves a submitted license renewal (with the new expiry date).
let approveMode = "verify";

const reactivateConfirmModal = document.getElementById(
  "reactivate-confirm-modal",
);
const reactivateCancelBtn = document.getElementById("reactivate-cancel-btn");
const reactivateConfirmBtn = document.getElementById("reactivate-confirm-btn");

const viewStats = document.getElementById("view-stats");
const viewActivity = document.getElementById("view-activity");
const activitySearchInput = document.getElementById("activity-search-input");
const activityCategoryTabs = document.getElementById("activity-category-tabs");
const activityListEl = document.getElementById("activity-list");

const viewDeactivation = document.getElementById("view-deactivation");
const deactivationSearchInput = document.getElementById(
  "deactivation-search-input",
);
const deactivationTableBody = document.getElementById(
  "deactivation-table-body",
);

const activityLoadMore = document.getElementById("activity-load-more");

const activityLoadMoreBtn = document.getElementById("activity-load-more-btn");
const activityChangesBlock = document.getElementById("activity-changes-block");
const activityChanges = document.getElementById("activity-changes");
const activityReasonBlock = document.getElementById("activity-reason-block");
const activityReason = document.getElementById("activity-reason");

const activityDetailPanel = document.getElementById("activity-detail-panel");
const activityDetailTitle = document.getElementById("activity-detail-title");
const activityDetailRows = document.getElementById("activity-detail-rows");
const activityDetailClose = document.getElementById("activity-detail-close");

const lightbox = document.getElementById("lightbox");
const lightboxImg = document.getElementById("lightbox-img");

const toast = document.getElementById("toast");

const logoutConfirmModal = document.getElementById("logout-confirm-modal");
const logoutCancelBtn = document.getElementById("logout-cancel-btn");
const logoutConfirmBtn = document.getElementById("logout-confirm-btn");

// ── Guard: must be signed in AND an admin ───────────────────────────
onAuthStateChanged(auth, async (user) => {
  if (!user) {
    window.location.href = "index.html";
    return;
  }

  const adminSnap = await get(ref(db, `admins/${user.uid}`));
  if (!adminSnap.exists() || adminSnap.val() !== true) {
    await signOut(auth);
    window.location.href = "index.html";
    return;
  }

  currentAdminUid = user.uid;
  currentAdminEmail = user.email;
  accountLabel.textContent = user.email;

  startListening();
  startActivityListening();
});

function closeAllModals() {
  overlay.classList.remove("visible");
  logoutConfirmModal.classList.remove("visible");
  approveConfirmModal.classList.remove("visible");
  reactivateConfirmModal.classList.remove("visible");
  activityDetailPanel.classList.remove("visible");
  reviewPanel.classList.remove("visible");
  deactivationPanel.classList.remove("visible");
  activeReviewUid = null;
  activeDeactivationUid = null;
  activeReasonAction = null;
}

function openLogoutConfirm() {
  overlay.classList.add("visible");
  logoutConfirmModal.classList.add("visible");
}

function closeLogoutConfirm() {
  overlay.classList.remove("visible");
  logoutConfirmModal.classList.remove("visible");
}

logoutBtn.addEventListener("click", () => {
  openLogoutConfirm();
});

logoutCancelBtn.addEventListener("click", closeLogoutConfirm);

logoutConfirmBtn.addEventListener("click", async () => {
  await writeAuditLog({
    activityType: "ADMIN_LOGOUT",
    category: "Admin Action",
    description: "Admin signed out",
    status: "Signed out",
  });
  await signOut(auth);
  window.location.href = "index.html";
});

// ── Sidebar nav ──────────────────────────────────────────────────────
navItems.forEach((item) => {
  item.addEventListener("click", () => {
    navItems.forEach((i) => i.classList.toggle("active", i === item));
    closeAllModals();
    const view = item.dataset.view;
    viewVerification.style.display = view === "verification" ? "block" : "none";
    viewDoctors.style.display = view === "doctors" ? "block" : "none";
    viewRenewals.style.display = view === "renewals" ? "block" : "none";
    viewUpdates.style.display = view === "updates" ? "block" : "none";
    viewDeactivation.style.display = view === "deactivation" ? "block" : "none";
    viewStats.style.display = view === "stats" ? "block" : "none";
    viewActivity.style.display = view === "activity" ? "block" : "none";
    if (view === "stats") resizeStatsCharts();
  });
});
// ── Live data ────────────────────────────────────────────────────────
function startListening() {
  const doctorsQuery = query(ref(db), orderByChild("role"), equalTo("doctor"));

  onValue(
    doctorsQuery,
    (snapshot) => {
      loadingRow.style.display = "none";
      allDoctors = [];

      snapshot.forEach((child) => {
        const val = child.val() || {};
        allDoctors.push({
          uid: child.key,
          name: val.name || "Unnamed",
          licenseNumber: val.licenseNumber || val.prcNumber || "—",
          specialization: val.specialization || "—",
          professionalTitle: val.professionalTitle || "",
          yearsOfExperience: val.yearsOfExperience || "",
          clinicAffiliation: val.clinicAffiliation || "",
          phone: val.phone || "—",
          email: val.email || "—",
          prcIdImageUrl: val.prcIdImageUrl || "",
          prcIdBackImageUrl: val.prcIdBackImageUrl || "",
          governmentIdImageUrl: val.governmentIdImageUrl || "",
          supportingDocuments: Array.isArray(val.supportingDocuments)
            ? val.supportingDocuments
            : [],
          verificationStatus: val.verificationStatus || "Pending",
          accountStatus: val.accountStatus || "Active",
          registeredAt: val.registeredAt || 0,
          reviewedBy: val.reviewedBy || "",
          reviewedByEmail: val.reviewedByEmail || "",
          reviewedAt: val.reviewedAt || 0,
          rejectionReason: val.rejectionReason || "",
          lastDecisionStatus: val.lastDecisionStatus || "",
          licenseExpiryDate: val.licenseExpiryDate || 0,
          suspensionCategory: val.suspensionCategory || "",
          renewalSubmittedAt: val.renewalSubmittedAt || 0,
          deactivationRequest: val.deactivationRequest || null,
          governmentIdType: val.governmentIdType || "",
          // A verified doctor's proposed credential changes (status
          // "Pending" / "Approved" / "Rejected"); the approved fields above
          // stay in force until an admin approves it.
          credentialUpdate: val.credentialUpdate || null,
        });
      });

      renderVerificationView();
      renderSpecializationTabs();
      renderDoctorsView();
      renderRenewalsView();
      renderUpdatesView();
      renderDeactivationView();
      renderStatsView();

      // If the panel is open for a doctor whose data just changed
      // (e.g. edited in another tab), refresh the open panel too.
      if (activeReviewUid) {
        const stillThere = allDoctors.find((d) => d.uid === activeReviewUid);
        if (stillThere) openReviewPanel(stillThere, /* fromRefresh */ true);
      }
    },
    (err) => {
      loadingRow.textContent =
        "Couldn't load doctors — check your connection and Firebase config.";
      console.error(err);
    },
  );
}

// ── Audit log writer (admin actions) ─────────────────────────────────
// Entries are append-only (database rules block edits and deletes) and
// stamped with the SERVER's clock, so they can't be backdated.
function cleanForFirebase(obj) {
  const out = {};
  Object.entries(obj).forEach(([k, v]) => {
    if (v === undefined || v === null || v === "") return;
    out[k] = v;
  });
  return out;
}

async function writeAuditLog(entry) {
  if (!currentAdminUid) return;
  try {
    await push(
      ref(db, "activityLogs"),
      cleanForFirebase({
        actorUid: currentAdminUid,
        actorName: currentAdminEmail || "Admin",
        actorRole: "admin",
        severity: "info",
        ...entry,
        timestamp: serverTimestamp(),
        platform: "web-admin",
      }),
    );
  } catch (err) {
    // A failed log must never block the admin's real action.
    console.error("Couldn't write audit log:", err);
  }
}

// ── Activity logs (audit trail) ──────────────────────────────────────
const ACTIVITY_PAGE_SIZE = 100;
let allActivities = [];
let activityVisibleLimit = ACTIVITY_PAGE_SIZE;
const DEFAULT_ACTIVITY_FILTERS = {
  category: "All",
  search: "",
};
let activityFilters = { ...DEFAULT_ACTIVITY_FILTERS };
const ACTIVITY_CATEGORY_MAP = {
  CONSULTATION_POSTED: "Consultation",
  CONSULTATION_UPDATED: "Consultation",
  CONSULTATION_CANCELLED: "Consultation",
  CONSULTATION_REQUEST_ACCEPTED: "Consultation",
  CONSULTATION_REQUEST_DECLINED: "Consultation",
  CONSULTATION_COMPLETED: "Consultation",
  HIGH_RISK_INTERACTION_REVIEWED: "Medication Safety Review",
  MEDICATION_REQUEST_APPROVED: "Medication Safety Review",
  MEDICATION_REQUEST_REJECTED: "Medication Safety Review",
  MEDICATION_ADDED: "Medication Management",
  MEDICATION_UPDATED: "Medication Management",
  MEDICATION_DISCONTINUED: "Medication Management",
  MEDICATION_LIST_REVIEWED: "Medication Management",
  PATIENT_CONNECTION_ACCEPTED: "Patient Connection",
  PATIENT_CONNECTION_REJECTED: "Patient Connection",
  PATIENT_UNLINKED: "Patient Connection",
  PROFILE_UPDATED: "Account",
  DOCTOR_LOGIN: "Account",
  DOCTOR_LOGOUT: "Account",
  DOCTOR_REGISTERED: "Verification",
  DOCTOR_RESUBMITTED: "Verification",
  CREDENTIAL_UPDATE_REQUESTED: "Verification",
  ADMIN_DOCTOR_APPROVED: "Admin Action",
  ADMIN_DOCTOR_REJECTED: "Admin Action",
  ADMIN_REQUESTED_RENEWAL: "Admin Action",
  ADMIN_RENEWAL_APPROVED: "Admin Action",
  ADMIN_RENEWAL_REJECTED: "Admin Action",
  ADMIN_CREDENTIAL_UPDATE_APPROVED: "Admin Action",
  ADMIN_CREDENTIAL_UPDATE_REJECTED: "Admin Action",
  ADMIN_DOCTOR_SUSPENDED: "Admin Action",
  ADMIN_DOCTOR_REACTIVATED: "Admin Action",
  ADMIN_CREATED: "Admin Action",
  ADMIN_REVOKED: "Admin Action",
  ADMIN_LOGIN: "Admin Action",
  ADMIN_LOGOUT: "Admin Action",
  ADMIN_VIEWED_DOCUMENTS: "Data Access",
  ADMIN_EXPORTED_LOGS: "Data Access",
  ADMIN_DOCTOR_DEACTIVATED: "Admin Action",
  ADMIN_DOCTOR_DEACTIVATION_DENIED: "Admin Action",
  PATIENT_RECORD_VIEWED: "Data Access",
  LOGIN_FAILED: "Security",
};

// Used only when an older log has no stored severity.
const SEVERITY_BY_TYPE = {
  ADMIN_DOCTOR_REJECTED: "warning",
  ADMIN_REQUESTED_RENEWAL: "warning",
  ADMIN_RENEWAL_REJECTED: "warning",
  ADMIN_CREDENTIAL_UPDATE_REJECTED: "warning",
  ADMIN_DOCTOR_SUSPENDED: "warning",
  ADMIN_REVOKED: "warning",
  ADMIN_CREATED: "warning",
  CREDENTIAL_UPDATE_REQUESTED: "warning",
  HIGH_RISK_INTERACTION_REVIEWED: "warning",
  LOGIN_FAILED: "warning",
};

function humanizeActivityType(type) {
  if (!type) return "Unknown activity";
  return type
    .toLowerCase()
    .split("_")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

function getStatusBadgeClass(status) {
  const s = (status || "").toLowerCase();
  const negative = [
    "cancelled",
    "declined",
    "rejected",
    "failed",
    "discontinued",
    "removed",
    "unlinked",
    "revoked",
    "suspended",
  ];
  const positive = [
    "completed",
    "accepted",
    "approved",
    "success",
    "added",
    "updated",
    "reviewed",
    "posted",
    "verified",
    "created",
    "reactivated",
  ];
  if (negative.some((k) => s.includes(k))) return "status-negative";
  if (positive.some((k) => s.includes(k))) return "status-positive";
  return "status-neutral";
}

function normalizeActivity(id, val) {
  const type = val.activityType || "";
  const actorUid = val.actorUid || val.doctorUid || "";
  return {
    id,
    actorUid,
    actorName: val.actorName || val.doctorName || "Unknown user",
    // Older logs only ever came from doctors
    actorRole: val.actorRole || (val.doctorUid ? "doctor" : ""),
    activityType: type,
    category: val.category || ACTIVITY_CATEGORY_MAP[type] || "Other",
    severity: val.severity || SEVERITY_BY_TYPE[type] || "info",
    patientUid: val.patientUid || "",
    patientCode: val.patientCode || "",
    targetUid: val.targetUid || "",
    targetName: val.targetName || "",
    description: val.description || humanizeActivityType(type),
    status: val.status || "",
    timestamp: Number(val.timestamp) || 0,
    relatedRecordId: val.relatedRecordId || "",
    initiatedBy: val.initiatedBy || "",
    initiatedByName: val.initiatedByName || "",
    approvedByName: val.approvedByName || "",
    requestedAt: Number(val.requestedAt) || 0,
    returnDate: Number(val.returnDate) || 0,
    adminNote: val.adminNote || "",
    requestReason: val.requestReason || "",
    reason: val.reason || "",
    changes:
      val.changes && typeof val.changes === "object" ? val.changes : null,
    appVersion: val.appVersion || "",
    platform: val.platform || "",
  };
}

function startActivityListening() {
  onValue(ref(db, "activityLogs"), (snapshot) => {
    allActivities = [];
    snapshot.forEach((child) => {
      allActivities.push(normalizeActivity(child.key, child.val() || {}));
    });
    renderActivityCategoryTabs();
    renderActivityView();
  });
}

function renderActivityCategoryTabs() {
  const counts = { All: allActivities.length };
  allActivities.forEach((a) => {
    counts[a.category] = (counts[a.category] || 0) + 1;
  });

  const categories = Object.keys(counts)
    .filter((c) => c !== "All")
    .sort((a, b) => a.localeCompare(b));

  if (
    activityFilters.category !== "All" &&
    !categories.includes(activityFilters.category)
  ) {
    activityFilters.category = "All";
  }

  const tabs = ["All", ...categories];
  activityCategoryTabs.innerHTML = tabs
    .map(
      (cat) => `
        <button class="tab${cat === activityFilters.category ? " active" : ""}" data-category="${escapeHtml(cat)}" type="button">
          ${escapeHtml(cat)} <span class="count">${counts[cat] || 0}</span>
        </button>
      `,
    )
    .join("");

  activityCategoryTabs.querySelectorAll(".tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      activityFilters.category = btn.dataset.category;
      activityVisibleLimit = ACTIVITY_PAGE_SIZE;
      renderActivityCategoryTabs();
      renderActivityView();
    });
  });

  renewalStatusTabButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      activeRenewalTab = btn.dataset.renewalStatus;
      renewalStatusTabButtons.forEach((b) =>
        b.classList.toggle("active", b === btn),
      );
      renderRenewalsView();
    });
  });

  renewalsSearchInput.addEventListener("input", () => {
    renewalsSearchTerm = renewalsSearchInput.value.trim().toLowerCase();
    renderRenewalsView();
  });
}
function getFilteredActivities() {
  const f = activityFilters;
  let list = allActivities.slice();

  if (f.category !== "All")
    list = list.filter((a) => a.category === f.category);
  if (f.search) {
    const term = f.search;
    list = list.filter((a) =>
      [a.actorName, a.description, a.patientCode, a.targetName, a.activityType]
        .join(" ")
        .toLowerCase()
        .includes(term),
    );
  }
  return list.sort((a, b) => b.timestamp - a.timestamp);
}

function renderActivityView() {
  const filtered = getFilteredActivities();
  activityListEl.innerHTML = "";

  if (filtered.length === 0) {
    const hasFilters =
      JSON.stringify(activityFilters) !==
      JSON.stringify(DEFAULT_ACTIVITY_FILTERS);
    const empty = document.createElement("div");
    empty.innerHTML = `
      <div class="empty-state-cell">
        <div class="icon">${hasFilters ? "🔍" : "📋"}</div>
        <h3>${hasFilters ? "No matching activity" : "No activity yet"}</h3>
        <p>${hasFilters ? "Try a different search or category." : "Actions by doctors, patients, caregivers and admins will appear here."}</p>
      </div>
    `;
    activityListEl.appendChild(empty);
    activityLoadMore.style.display = "none";
    return;
  }

  filtered
    .slice(0, activityVisibleLimit)
    .forEach((a) => activityListEl.appendChild(buildActivityListItem(a)));

  activityLoadMore.style.display =
    filtered.length > activityVisibleLimit ? "block" : "none";
  activityLoadMoreBtn.textContent = `Show more (${filtered.length - activityVisibleLimit} left)`;
}

function formatActivityDate(ts) {
  return ts
    ? new Date(ts).toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
      })
    : "—";
}

function buildActivityListItem(a) {
  const row = document.createElement("div");
  row.className = "activity-row";

  const initials = getInitials(a.actorName);
  const avatarColor = getAvatarColor(a.actorUid || a.actorName);

  const subParts = [a.category];
  if (a.targetName) subParts.push(a.targetName);
  else if (a.patientCode) subParts.push(a.patientCode);
  let sub = subParts.join(" · ");
  if (a.reason) sub += ` — "${a.reason}"`;

  const badge = a.status
    ? `<span class="badge ${getStatusBadgeClass(a.status)}">${escapeHtml(a.status)}</span>`
    : `<span class="badge sev-${escapeHtml(a.severity)}">${escapeHtml(a.severity)}</span>`;

  row.innerHTML = `
    <div class="activity-row-icon" style="background:${avatarColor.bg}; color:${avatarColor.fg}">${escapeHtml(initials)}</div>
    <div class="activity-row-main">
      <div class="activity-row-title">${escapeHtml(a.actorName)} · ${escapeHtml(a.description)}</div>
      <div class="activity-row-sub">${escapeHtml(sub)}</div>
      <div class="activity-row-time">${formatActivityDate(a.timestamp)}</div>
    </div>
    <div class="activity-row-badge">${badge}</div>
  `;
  row.addEventListener("click", () => openActivityDetail(a));
  return row;
}

function detailRow(label, value, mono) {
  return `<div class="claim-row"><div class="k">${escapeHtml(label)}</div><div class="v${mono ? " mono" : ""}">${escapeHtml(value || "—")}</div></div>`;
}

function openActivityDetail(a) {
  activityDetailTitle.textContent = a.description;
  const when = a.timestamp
    ? `${new Date(a.timestamp).toLocaleString()} (${new Date(a.timestamp).toISOString()})`
    : "—";

  // Always-relevant fields, plus fields that only apply to some activity
  // types (e.g. "Patient code" means nothing for an admin sign-out) —
  // those are only shown when the log entry actually has a value for
  // them, instead of printing a row of "—" every time.
  activityDetailRows.innerHTML =
    detailRow("Who", a.actorName) +
    detailRow("Role", a.actorRole) +
    detailRow("Category", a.category) +
    detailRow("Severity", a.severity) +
    detailRow("Activity type", a.activityType, true) +
    (a.status ? detailRow("Status", a.status) : "") +
    (a.patientCode ? detailRow("Patient code", a.patientCode, true) : "") +
    (a.targetName ? detailRow("Target", a.targetName) : "") +
    (a.initiatedBy
      ? detailRow(
          "Initiated by",
          `${a.initiatedBy === "admin" ? "Admin" : "Doctor"}${a.initiatedByName ? " — " + a.initiatedByName : ""}`,
        )
      : "") +
    (a.approvedByName
      ? detailRow(
          a.initiatedBy === "admin" ? "Performed by admin" : "Reviewed by admin",
          a.approvedByName,
        )
      : "") +
    (a.requestedAt
      ? detailRow("Requested at", new Date(a.requestedAt).toLocaleString())
      : "") +
    (a.returnDate
      ? detailRow("Return date", new Date(a.returnDate).toLocaleDateString())
      : "") +
    (a.adminNote ? detailRow("Admin note", a.adminNote) : "") +
    (a.requestReason
      ? detailRow("Doctor's request reason", a.requestReason)
      : "") +
    (a.relatedRecordId
      ? detailRow("Related record", a.relatedRecordId, true)
      : "") +
    detailRow("Actor ID", a.actorUid, true) +
    detailRow(
      "Source",
      [a.platform, a.appVersion].filter(Boolean).join(" · "),
    ) +
    detailRow("When", when);

  const entries = a.changes ? Object.entries(a.changes) : [];
  activityChangesBlock.style.display = entries.length ? "block" : "none";
  activityChanges.innerHTML = entries
    .map(([field, v]) => {
      const from = v && typeof v === "object" ? v.from : "";
      const to = v && typeof v === "object" ? v.to : v;
      return `<div class="change-row">
        <div class="field">${escapeHtml(field)}</div>
        <div class="from">${escapeHtml(String(from ?? "—"))}</div>
        <div class="to">${escapeHtml(String(to ?? "—"))}</div>
      </div>`;
    })
    .join("");

  activityReasonBlock.style.display = a.reason ? "block" : "none";
  activityReason.textContent = a.reason || "";

  overlay.classList.add("visible");
  activityDetailPanel.classList.add("visible");
}

function closeActivityDetail() {
  activityDetailPanel.classList.remove("visible");
}

activityDetailClose.addEventListener("click", closeActivityDetail);

// ── Activity filters ────────────────────────────────────────────────
activitySearchInput.addEventListener("input", () => {
  activityFilters.search = activitySearchInput.value.trim().toLowerCase();
  activityVisibleLimit = ACTIVITY_PAGE_SIZE;
  renderActivityView();
});

activityLoadMoreBtn.addEventListener("click", () => {
  activityVisibleLimit += ACTIVITY_PAGE_SIZE;
  renderActivityView();
});

// ── Verification view: status tabs / search ─────────────────────────
statusTabButtons.forEach((btn) => {
  btn.addEventListener("click", () => {
    activeStatusTab = btn.dataset.status;
    statusTabButtons.forEach((b) => b.classList.toggle("active", b === btn));
    renderVerificationView();
  });
});

verifySearchInput.addEventListener("input", () => {
  verifySearchTerm = verifySearchInput.value.trim().toLowerCase();
  renderVerificationView();
});

function renderVerificationView() {
  const counts = { Pending: 0, Verified: 0, Rejected: 0 };
  allDoctors.forEach((d) => {
    counts[d.verificationStatus] = (counts[d.verificationStatus] || 0) + 1;
  });

  document.getElementById("count-pending").textContent = counts.Pending || 0;
  document.getElementById("count-verified").textContent = counts.Verified || 0;
  document.getElementById("count-rejected").textContent = counts.Rejected || 0;
  setNavBadge("count-verification-badge", counts.Pending || 0);

  let filtered = allDoctors.filter(
    (d) => d.verificationStatus === activeStatusTab,
  );

  if (verifySearchTerm) {
    filtered = filtered.filter(
      (d) =>
        d.name.toLowerCase().includes(verifySearchTerm) ||
        d.licenseNumber.toLowerCase().includes(verifySearchTerm) ||
        d.email.toLowerCase().includes(verifySearchTerm),
    );
  }

  // Oldest pending first — first submitted, first reviewed
  filtered.sort((a, b) => (a.registeredAt || 0) - (b.registeredAt || 0));

  verificationTableBody.innerHTML = "";

  if (filtered.length === 0) {
    let icon = "✅";
    let title = "No Pending Doctor Verifications";
    let desc = "New doctor registrations will appear here for review.";

    if (verifySearchTerm) {
      icon = "🔍";
      title = "No matches";
      desc = "No doctors match your search in this tab.";
    } else if (activeStatusTab === "Verified") {
      icon = "🩺";
      title = "No verified doctors yet";
      desc = "Verified accounts will be listed here.";
    } else if (activeStatusTab === "Rejected") {
      icon = "🗂️";
      title = "No Unsuccessful Verifications";
      desc = "Applications marked Verification Unsuccessful will appear here.";
    }

    verificationTableBody.appendChild(buildEmptyRow(icon, title, desc));
    return;
  }

  filtered.forEach((d) => verificationTableBody.appendChild(buildRow(d)));
}

// ── Doctors view: specialization tabs / search ──────────────────────
specializationSelect.addEventListener("change", () => {
  activeSpecTab = specializationSelect.value;
  renderDoctorsView();
});

doctorsSearchInput.addEventListener("input", () => {
  doctorsSearchTerm = doctorsSearchInput.value.trim().toLowerCase();
  renderDoctorsView();
});

function renderSpecializationTabs() {
  const specs = buildSpecializationList(allDoctors);

  // Keep the current selection if it still exists in the data,
  // otherwise fall back to "All".
  if (
    activeSpecTab !== "All" &&
    !specs.some((s) => s.toLowerCase() === activeSpecTab.toLowerCase())
  ) {
    activeSpecTab = "All";
  }

  let html = `<option value="All">All (${allDoctors.length})</option>`;
  specs.forEach((spec) => {
    const count = allDoctors.filter((d) => doctorMatchesSpec(d, spec)).length;
    html += `<option value="${escapeHtml(spec)}">${escapeHtml(spec)} (${count})</option>`;
  });

  specializationSelect.innerHTML = html;
  specializationSelect.value = activeSpecTab;
}
function renderDoctorsView() {
  let filtered = allDoctors.filter((d) => doctorMatchesSpec(d, activeSpecTab));

  if (doctorsSearchTerm) {
    filtered = filtered.filter(
      (d) =>
        d.name.toLowerCase().includes(doctorsSearchTerm) ||
        d.licenseNumber.toLowerCase().includes(doctorsSearchTerm) ||
        d.email.toLowerCase().includes(doctorsSearchTerm),
    );
  }

  filtered.sort((a, b) => a.name.localeCompare(b.name));

  doctorsTableBody.innerHTML = "";

  if (filtered.length === 0) {
    const icon = doctorsSearchTerm ? "🔍" : "🩺";
    const title = doctorsSearchTerm ? "No matches" : "No doctors here yet";
    const desc = doctorsSearchTerm
      ? "No doctors match your search in this specialization."
      : "Doctors with this specialization will appear here.";
    doctorsTableBody.appendChild(buildEmptyRow(icon, title, desc));
    return;
  }

  filtered.forEach((d) => doctorsTableBody.appendChild(buildRow(d)));
}

// ── Statistics charts ────────────────────────────────────────────────
let funnelChart = null;
let growthChart = null;
let specChart = null;

function renderStatsView() {
  if (typeof Chart === "undefined") return; // CDN blocked/offline — skip quietly
  renderFunnelChart();
  renderGrowthChart();
  renderSpecializationChart();
}
// ── Credential updates (verified doctors' proposed changes) ─────────
function hasPendingUpdate(d) {
  return (
    d.verificationStatus === "Verified" &&
    !!d.credentialUpdate &&
    d.credentialUpdate.status === "Pending"
  );
}

// Firebase returns an array for dense keys and an object for sparse ones.
function docArray(v) {
  if (Array.isArray(v)) return v.filter(Boolean);
  if (v && typeof v === "object") return Object.values(v).filter(Boolean);
  return [];
}

function renderUpdatesView() {
  const pending = allDoctors
    .filter(hasPendingUpdate)
    .sort(
      (a, b) =>
        (a.credentialUpdate.submittedAt || 0) -
        (b.credentialUpdate.submittedAt || 0),
    );
  setNavBadge("count-updates-badge", pending.length);

  const filtered = updatesSearchTerm
    ? pending.filter(
        (d) =>
          d.name.toLowerCase().includes(updatesSearchTerm) ||
          d.licenseNumber.toLowerCase().includes(updatesSearchTerm) ||
          d.email.toLowerCase().includes(updatesSearchTerm),
      )
    : pending;

  updatesTableBody.innerHTML = "";
  if (filtered.length === 0) {
    updatesTableBody.appendChild(
      buildEmptyRow(
        updatesSearchTerm ? "🔍" : "✅",
        updatesSearchTerm ? "No matching doctors" : "No credential updates",
        updatesSearchTerm
          ? "Try a different name, license number, or email."
          : "Credential updates sent by verified doctors will appear here.",
      ),
    );
    return;
  }
  filtered.forEach((d) => {
    const tr = buildRow(d);
    const badge = tr.querySelector(".badge");
    if (badge) {
      badge.className = "badge pending";
      badge.textContent = "Update to review";
    }
    const sent = d.credentialUpdate.submittedAt;
    const dateCell = tr.querySelector(".doctor-row-date");
    if (dateCell) {
      dateCell.textContent = sent
        ? new Date(sent).toLocaleDateString(undefined, {
            month: "short",
            day: "numeric",
            year: "numeric",
          })
        : "—";
    }
    updatesTableBody.appendChild(tr);
  });
}

updatesSearchInput.addEventListener("input", () => {
  updatesSearchTerm = updatesSearchInput.value.trim().toLowerCase();
  renderUpdatesView();
});

function renderRenewalsView() {
  const isRenewalSuspended = (d) =>
    d.verificationStatus === "Verified" &&
    d.accountStatus === "Suspended" &&
    d.suspensionCategory === "license-renewal";

  const awaitingUpload = allDoctors.filter(
    (d) => isRenewalSuspended(d) && !d.renewalSubmittedAt,
  );
  const pendingReview = allDoctors.filter(
    (d) => isRenewalSuspended(d) && d.renewalSubmittedAt,
  );

  document.getElementById("count-awaiting-upload").textContent =
    awaitingUpload.length;
  document.getElementById("count-pending-review").textContent =
    pendingReview.length;
  setNavBadge("count-renewals-badge", pendingReview.length);

  let filtered =
    activeRenewalTab === "awaiting-upload" ? awaitingUpload : pendingReview;

  if (renewalsSearchTerm) {
    filtered = filtered.filter(
      (d) =>
        d.name.toLowerCase().includes(renewalsSearchTerm) ||
        d.licenseNumber.toLowerCase().includes(renewalsSearchTerm) ||
        d.email.toLowerCase().includes(renewalsSearchTerm),
    );
  }

  filtered.sort((a, b) => a.name.localeCompare(b.name));

  renewalsTableBody.innerHTML = "";

  if (filtered.length === 0) {
    const icon = renewalsSearchTerm ? "🔍" : "✅";
    const title = renewalsSearchTerm
      ? "No matches"
      : activeRenewalTab === "awaiting-upload"
        ? "No one waiting on a renewal"
        : "No Pending Renewal Submissions";
    const desc = renewalsSearchTerm
      ? "No doctors match your search in this tab."
      : activeRenewalTab === "awaiting-upload"
        ? "Doctors you suspend for an expired or expiring license will appear here."
        : "Doctor license renewal submissions awaiting admin review will appear here.";
    renewalsTableBody.appendChild(buildEmptyRow(icon, title, desc));
    return;
  }

  filtered.forEach((d) => renewalsTableBody.appendChild(buildRow(d)));
}
// Sidebar count badge: shows the number, hidden at 0.
function setNavBadge(id, count) {
  const badge = document.getElementById(id);
  if (!badge) return;
  badge.textContent = count ? String(count) : "";
  badge.style.display = count ? "inline-block" : "none";
}

// ── Deactivation requests ────────────────────────────────────────────
let deactivationSearchTerm = "";

deactivationSearchInput.addEventListener("input", () => {
  deactivationSearchTerm = deactivationSearchInput.value.trim().toLowerCase();
  renderDeactivationView();
});

function getPendingDeactivations() {
  return allDoctors.filter(
    (d) => d.deactivationRequest && d.deactivationRequest.status === "Pending",
  );
}

function renderDeactivationView() {
  const pending = getPendingDeactivations();
  setNavBadge("count-deactivation-badge", pending.length);

  let filtered = pending;
  if (deactivationSearchTerm) {
    filtered = filtered.filter(
      (d) =>
        d.name.toLowerCase().includes(deactivationSearchTerm) ||
        d.licenseNumber.toLowerCase().includes(deactivationSearchTerm) ||
        d.email.toLowerCase().includes(deactivationSearchTerm),
    );
  }
  filtered.sort(
    (a, b) =>
      (a.deactivationRequest?.requestedAt || 0) -
      (b.deactivationRequest?.requestedAt || 0),
  );

  deactivationTableBody.innerHTML = "";

  if (filtered.length === 0) {
    const icon = deactivationSearchTerm ? "🔍" : "✅";
    const title = deactivationSearchTerm
      ? "No matches"
      : "No pending Deactivation requests";
    const desc = deactivationSearchTerm
      ? "No doctors match your search."
      : "Doctors who request to deactivate their account will appear here.";
    deactivationTableBody.appendChild(buildEmptyRow(icon, title, desc));
    return;
  }

  filtered.forEach((d) =>
    deactivationTableBody.appendChild(buildDeactivationRow(d)),
  );
}

function buildDeactivationRow(d) {
  const tr = document.createElement("tr");
  tr.className = "doctor-row";
  tr.addEventListener("click", () => openDeactivationPanel(d));

  const initials = getInitials(d.name);
  const avatarColor = getAvatarColor(d.uid);
  const req = d.deactivationRequest || {};
  const requestedStr = req.requestedAt
    ? new Date(req.requestedAt).toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
        year: "numeric",
      })
    : "—";

  tr.innerHTML = `
    <td>
      <div class="doctor-row-user">
        <div class="avatar" style="background:${avatarColor.bg}; color:${avatarColor.fg}">${escapeHtml(initials)}</div>
        <div>
          <div class="doctor-row-name">${escapeHtml(d.name)}</div>
          <div class="doctor-row-sub">PRC ${escapeHtml(d.licenseNumber)}</div>
        </div>
      </div>
    </td>
    <td>${escapeHtml(req.reason || "—")}</td>
    <td id="deactivation-patient-count-${d.uid}">…</td>
    <td class="doctor-row-date">${requestedStr}</td>
    <td><span class="badge expiring-soon">Pending</span></td>
  `;

  // Fill in the patient count asynchronously without blocking the row render.
  get(ref(db, `${d.uid}/linkedPatients`)).then((snap) => {
    const count = snap.exists() ? Object.keys(snap.val()).length : 0;
    const cell = document.getElementById(`deactivation-patient-count-${d.uid}`);
    if (!cell) return;
    cell.innerHTML =
      count > 0
        ? `<span class="badge expiring-soon">⚠ ${count} linked</span>`
        : `<span style="color:#6b7280;">None</span>`;
  });

  return tr;
}

const deactivationPanel = document.getElementById("deactivation-panel");
const deactivationNameEl = document.getElementById("deactivation-name");
const deactivationReasonEl = document.getElementById("deactivation-reason");
const deactivationPatientsWarning = document.getElementById(
  "deactivation-patients-warning",
);
const deactivationPatientsList = document.getElementById(
  "deactivation-patients-list",
);
const deactivationReturnDateInput = document.getElementById(
  "deactivation-return-date",
);
const deactivationAdminNote = document.getElementById(
  "deactivation-admin-note",
);
const deactivationCloseBtn = document.getElementById("deactivation-close");
const deactivationApproveBtn = document.getElementById(
  "deactivation-approve-btn",
);
const deactivationDenyBtn = document.getElementById("deactivation-deny-btn");

async function openDeactivationPanel(d) {
  activeDeactivationUid = d.uid;
  deactivationNameEl.textContent = d.name;
  const req = d.deactivationRequest || {};
  let reasonText = req.reason || "—";
  if (req.returnDate) {
    const requestedStr = new Date(req.returnDate).toLocaleDateString(
      undefined,
      {
        month: "short",
        day: "numeric",
        year: "numeric",
      },
    );
    reasonText += ` (doctor requested return: ${requestedStr})`;
  }
  deactivationReasonEl.textContent = reasonText;
  deactivationReturnDateInput.value = req.returnDate
    ? new Date(req.returnDate).toISOString().slice(0, 10)
    : "";
  deactivationAdminNote.value = "";
  resetDenyStep();

  const maxDate = new Date();
  maxDate.setDate(maxDate.getDate() + 90);
  deactivationReturnDateInput.max = maxDate.toISOString().slice(0, 10);
  deactivationReturnDateInput.min = new Date().toISOString().slice(0, 10);

  deactivationPatientsWarning.textContent = "Checking linked patients…";
  deactivationPatientsList.innerHTML = "";
  // Approval stays locked until the linked-patient check says it's safe.
  setDeactivationApprovalBlocked(true, "Checking linked patients…");

  overlay.classList.add("visible");
  deactivationPanel.classList.add("visible");

  let entries;
  try {
    entries = await fetchLinkedPatients(d.uid);
  } catch (err) {
    console.error(err);
    if (activeDeactivationUid !== d.uid) return;
    deactivationPatientsWarning.innerHTML =
      '<span style="color:#991b1b;font-weight:700;">Couldn\'t check linked patients.</span> Approval is disabled until the check succeeds — close and reopen this request to try again.';
    setDeactivationApprovalBlocked(true, "Couldn't verify linked patients");
    return;
  }
  // The admin may have closed or switched requests while this was loading.
  if (activeDeactivationUid !== d.uid) return;

  if (entries.length === 0) {
    deactivationPatientsWarning.innerHTML =
      '<span style="color:#166534;">No patients currently linked — safe to approve.</span>';
    setDeactivationApprovalBlocked(false);
    return;
  }

  const count = `${entries.length} active patient${entries.length === 1 ? "" : "s"}`;
  deactivationPatientsWarning.innerHTML =
    `<span style="color:#991b1b;font-weight:700;">⛔ This request can't be approved — the doctor still has ${count} linked.</span><br>` +
    `A doctor can't be deactivated while patients depend on them, because those patients would be left without a doctor. ` +
    `Ask the doctor to unlink or hand over these patients first, then they can submit a new request. ` +
    `Use <strong>Deny</strong> to close this request — a note for the doctor has been filled in below.`;
  deactivationPatientsList.innerHTML = entries
    .map(
      ([, p]) =>
        `<div class="claim-row"><div class="k">${escapeHtml(p.name || "Patient")}</div><div class="v mono">${escapeHtml(p.patientcode || "—")}</div></div>`,
    )
    .join("");
  setDeactivationApprovalBlocked(true, "Can't approve — patients still linked");

  // Pre-fill the denial note (required for Deny) so the admin can deny in one
  // click; it's still editable and only filled if the admin hasn't typed yet.
  if (!deactivationAdminNote.value.trim()) {
    deactivationAdminNote.value =
      `Your deactivation request can't be approved because you still have ${count} linked to your account. ` +
      `Please unlink or hand over your patients first, then submit a new request.`;
  }
}

async function fetchLinkedPatients(uid) {
  const snap = await get(ref(db, `${uid}/linkedPatients`));
  if (!snap.exists()) return [];
  return Object.entries(snap.val() || {});
}

const DEACTIVATION_APPROVE_LABEL = "Approve deactivation";
function setDeactivationApprovalBlocked(blocked, label) {
  deactivationApproveBtn.disabled = blocked;
  deactivationApproveBtn.classList.toggle("is-blocked", blocked);
  deactivationApproveBtn.setAttribute("aria-disabled", blocked ? "true" : "false");
  deactivationApproveBtn.textContent = blocked
    ? `🔒 ${label || DEACTIVATION_APPROVE_LABEL}`
    : DEACTIVATION_APPROVE_LABEL;
  deactivationApproveBtn.title = blocked ? label || "" : "";
}

// ── Deny: two-step (write/confirm the reason, then confirm the denial) ──
const DENY_LABEL = "Deny";
const DENY_CONFIRM_LABEL = "Confirm denial";
const DENIAL_REASON_MIN_CHARS = 15;
let denyAwaitingConfirm = false;

function resetDenyStep() {
  denyAwaitingConfirm = false;
  deactivationDenyBtn.textContent = DENY_LABEL;
  deactivationAdminNote.style.outline = "";
}

deactivationAdminNote.addEventListener("input", resetDenyStep);

function validateDenialReason(note) {
  if (!note) return "Enter a reason for the denial — it will be emailed to the doctor.";
  if (note.length < DENIAL_REASON_MIN_CHARS) {
    return `The denial reason is too short — explain why in at least ${DENIAL_REASON_MIN_CHARS} characters.`;
  }
  if ((note.match(/[A-Za-zÀ-ÿ]{2,}/g) || []).length < 3) {
    return "Describe the denial reason in at least 3 words.";
  }
  return null;
}

function closeDeactivationPanel() {
  resetDenyStep();
  overlay.classList.remove("visible");
  deactivationPanel.classList.remove("visible");
  activeDeactivationUid = null;
}

deactivationCloseBtn.addEventListener("click", closeDeactivationPanel);

deactivationApproveBtn.addEventListener("click", async () => {
  const uid = activeDeactivationUid;
  const doctor = allDoctors.find((d) => d.uid === uid);
  if (!doctor) return;

  const dateStr = deactivationReturnDateInput.value;
  const returnDate = dateStr ? new Date(dateStr + "T00:00:00").getTime() : null;

  deactivationApproveBtn.disabled = true;
  let approved = false;
  try {
    // Re-check right before writing: a patient may have linked since the
    // panel opened. Any linked patient blocks approval.
    const linked = await fetchLinkedPatients(uid);
    if (linked.length > 0) {
      showToast(
        `Can't approve — ${linked.length} patient${linked.length === 1 ? " is" : "s are"} still linked to this doctor.`,
        true,
      );
      if (activeDeactivationUid === uid) openDeactivationPanel(doctor);
      return;
    }

    await update(ref(db, uid), {
      accountStatus: "Deactivated",
      "deactivationRequest/status": "Approved",
      "deactivationRequest/initiatedBy": "doctor",
      "deactivationRequest/reviewedBy": currentAdminUid,
      "deactivationRequest/reviewedByEmail": currentAdminEmail,
      "deactivationRequest/reviewedAt": Date.now(),
      "deactivationRequest/adminNote":
        deactivationAdminNote.value.trim() || null,
      "deactivationRequest/returnDate": returnDate,
    });
    await writeAuditLog({
      activityType: "ADMIN_DOCTOR_DEACTIVATED",
      category: "Admin Action",
      description: `Approved doctor-initiated deactivation request from ${doctor.name}`,
      status: "Deactivated",
      severity: "warning",
      targetUid: uid,
      targetName: doctor.name,
      reason: doctor.deactivationRequest?.reason || "",
      adminNote: deactivationAdminNote.value.trim(),
      initiatedBy: "doctor",
      initiatedByName: doctor.name,
      approvedByName: currentAdminEmail || "Admin",
      requestedAt: doctor.deactivationRequest?.requestedAt || null,
      returnDate,
      changes: {
        accountStatus: {
          from: doctor.accountStatus || "Active",
          to: "Deactivated",
        },
        deactivationRequest: { from: "Pending", to: "Approved" },
      },
    });
    showToast(
      returnDate
        ? "Deactivation approved — doctor can reactivate themselves once the return date arrives."
        : "Deactivation approved — reactivation needs an admin.",
    );
    approved = true;
    closeDeactivationPanel();
  } catch (err) {
    console.error(err);
    showToast(
      "Couldn't approve this request. Check your connection and try again.",
      true,
    );
  } finally {
    // Only re-enable after a successful approval or a write error. When
    // approval was blocked, openDeactivationPanel() owns the button state.
    if (approved || deactivationApproveBtn.textContent === DEACTIVATION_APPROVE_LABEL) {
      deactivationApproveBtn.disabled = false;
    }
  }
});

deactivationDenyBtn.addEventListener("click", async () => {
  const uid = activeDeactivationUid;
  const doctor = allDoctors.find((d) => d.uid === uid);
  if (!doctor) return;

  const note = deactivationAdminNote.value.replace(/\s+/g, " ").trim();
  const error = validateDenialReason(note);
  if (error) {
    resetDenyStep();
    showToast(error, true);
    deactivationAdminNote.focus();
    return;
  }

  // First click: make the admin review (or edit) the reason — it may have
  // been pre-filled. Second click actually denies.
  if (!denyAwaitingConfirm) {
    denyAwaitingConfirm = true;
    deactivationDenyBtn.textContent = DENY_CONFIRM_LABEL;
    deactivationAdminNote.style.outline = "2px solid #dc2626";
    deactivationAdminNote.focus();
    showToast(
      "Review the denial reason — it will be emailed to the doctor. Click “Confirm denial” to send.",
    );
    return;
  }

  deactivationDenyBtn.disabled = true;
  try {
    await update(ref(db, uid), {
      "deactivationRequest/status": "Denied",
      "deactivationRequest/reviewedBy": currentAdminUid,
      "deactivationRequest/reviewedByEmail": currentAdminEmail,
      "deactivationRequest/reviewedAt": Date.now(),
      "deactivationRequest/adminNote": note,
    });
    await writeAuditLog({
      activityType: "ADMIN_DOCTOR_DEACTIVATION_DENIED",
      category: "Admin Action",
      description: `Denied doctor-initiated deactivation request from ${doctor.name}`,
      status: "Denied",
      targetUid: uid,
      targetName: doctor.name,
      reason: note,
      requestReason: doctor.deactivationRequest?.reason || "",
      initiatedBy: "doctor",
      initiatedByName: doctor.name,
      approvedByName: currentAdminEmail || "Admin",
      requestedAt: doctor.deactivationRequest?.requestedAt || null,
      changes: {
        accountStatus: {
          from: doctor.accountStatus || "Active",
          to: doctor.accountStatus || "Active",
        },
        deactivationRequest: { from: "Pending", to: "Denied" },
      },
    });
    showToast("Request denied — the doctor has been emailed the reason.");
    resetDenyStep();
    closeDeactivationPanel();
  } catch (err) {
    console.error(err);
    showToast(
      "Couldn't deny this request. Check your connection and try again.",
      true,
    );
  } finally {
    deactivationDenyBtn.disabled = false;
  }
});

// Chart.js can't measure a canvas correctly while its container is
// display:none (which it is until this tab is actually opened), so force
// each chart to re-measure itself right after the tab becomes visible.
function resizeStatsCharts() {
  requestAnimationFrame(() => {
    funnelChart?.resize();
    growthChart?.resize();
    specChart?.resize();
  });
}

function renderFunnelChart() {
  const counts = { Pending: 0, Verified: 0, Rejected: 0 };
  allDoctors.forEach((d) => {
    counts[d.verificationStatus] = (counts[d.verificationStatus] || 0) + 1;
  });

  const canvas = document.getElementById("chart-funnel");
  if (!canvas) return;
  if (funnelChart) funnelChart.destroy();
  funnelChart = new Chart(canvas, {
    type: "bar",
    data: {
      labels: ["Pending", "Verified", "Verification Unsuccessful"],
      datasets: [
        {
          data: [counts.Pending, counts.Verified, counts.Rejected],
          backgroundColor: ["#f59e0b", "#16a34a", "#dc2626"],
          borderRadius: 6,
        },
      ],
    },
    options: {
      indexAxis: "y",
      plugins: { legend: { display: false } },
      scales: { x: { beginAtZero: true, ticks: { precision: 0 } } },
    },
  });
}

function renderGrowthChart() {
  const buckets = {}; // "YYYY-MM-DD" -> count
  allDoctors.forEach((d) => {
    if (!d.registeredAt) return;
    const date = new Date(d.registeredAt);
    const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
    buckets[key] = (buckets[key] || 0) + 1;
  });

  const sortedKeys = Object.keys(buckets).sort();
  const labels = sortedKeys.map((k) => {
    const [y, m, day] = k.split("-");
    return new Date(Number(y), Number(m) - 1, Number(day)).toLocaleString(
      undefined,
      { month: "short", day: "numeric" },
    );
  });
  const data = sortedKeys.map((k) => buckets[k]);

  const canvas = document.getElementById("chart-growth");
  if (!canvas) return;
  if (growthChart) growthChart.destroy();
  growthChart = new Chart(canvas, {
    type: "line",
    data: {
      labels,
      datasets: [
        {
          label: "New doctors",
          data,
          borderColor: "#1d4ed8",
          backgroundColor: "rgba(29,78,216,0.1)",
          tension: 0.3,
          fill: true,
          pointRadius: 3,
        },
      ],
    },
    options: {
      plugins: { legend: { display: false } },
      scales: { y: { beginAtZero: true, ticks: { precision: 0 } } },
    },
  });
}

function renderSpecializationChart() {
  const specs = buildSpecializationList(allDoctors);
  const data = specs.map(
    (spec) => allDoctors.filter((d) => doctorMatchesSpec(d, spec)).length,
  );

  const canvas = document.getElementById("chart-specialization");
  if (!canvas) return;
  if (specChart) specChart.destroy();
  specChart = new Chart(canvas, {
    type: "doughnut",
    data: {
      labels: specs,
      datasets: [
        {
          data,
          backgroundColor: [
            "#1d4ed8",
            "#16a34a",
            "#f59e0b",
            "#dc2626",
            "#6d28d9",
            "#be185d",
            "#0891b2",
            "#65a30d",
          ],
        },
      ],
    },
    options: {
      plugins: { legend: { position: "right" } },
    },
  });
}

// ── Shared row / empty-state builders ───────────────────────────────
function buildEmptyRow(icon, title, desc) {
  const tr = document.createElement("tr");
  const td = document.createElement("td");
  td.colSpan = 5;
  td.innerHTML = `
    <div class="empty-state-cell">
      <div class="icon">${icon}</div>
      <h3>${escapeHtml(title)}</h3>
      <p>${escapeHtml(desc)}</p>
    </div>
  `;
  tr.appendChild(td);
  return tr;
}

function buildRow(d) {
  const tr = document.createElement("tr");
  tr.className = "doctor-row";
  tr.addEventListener("click", () => openReviewPanel(d));

  const initials = getInitials(d.name);
  const avatarColor = getAvatarColor(d.uid);
  const isSuspended =
    d.verificationStatus === "Verified" && d.accountStatus === "Suspended";
  const isRenewal = isSuspended && d.suspensionCategory === "license-renewal";
  const displayStatus = isRenewal
    ? d.renewalSubmittedAt
      ? "Renewal Submitted"
      : "Renewal Pending"
    : isSuspended
      ? "Suspended"
      : displayLabel(d.verificationStatus);
  const badgeClass = isSuspended
    ? "suspended"
    : d.verificationStatus.toLowerCase();
  const dateStr = d.registeredAt
    ? new Date(d.registeredAt).toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
        year: "numeric",
      })
    : "Date unknown";

  tr.innerHTML = `
    <td>
      <div class="doctor-row-user">
        <div class="avatar" style="background:${avatarColor.bg}; color:${avatarColor.fg}">${escapeHtml(initials)}</div>
        <div>
          <div class="doctor-row-name">${escapeHtml(d.name)}</div>
          <div class="doctor-row-sub">PRC ${escapeHtml(d.licenseNumber)}</div>
        </div>
      </div>
    </td>
    <td>
      <div class="doctor-row-contact">
        <div>${escapeHtml(d.email)}</div>
        <div class="doctor-row-sub">${escapeHtml(d.phone)}</div>
      </div>
    </td>
    <td>${escapeHtml(d.specialization)}</td>
      <td>
      <span class="badge ${badgeClass}">${escapeHtml(displayStatus)}</span>
      ${expiryBadgeHtml(d)}
    </td>
    <td class="doctor-row-date">${dateStr}</td>
  `;
  return tr;
}

function expiryBadgeHtml(d) {
  const exp = getLicenseExpiryStatus(d);
  if (!exp) return "";
  return `<span class="badge ${exp.cls}" style="margin-left:4px;">${escapeHtml(exp.label)}</span>`;
}

// ── Review panel: which action buttons show for the doctor's state ──
function applyReviewButtonsForState(d) {
  actionReasonField.classList.remove("visible");
  btnConfirmAction.style.display = "none";
  btnCancelAction.style.display = "none";

  const isPending = d.verificationStatus === "Pending";
  const isVerified = d.verificationStatus === "Verified";
  const isSuspended = isVerified && d.accountStatus === "Suspended";
  const isDeactivated = isVerified && d.accountStatus === "Deactivated";
  const isLockedOut = isSuspended || isDeactivated;
  // A renewed license was uploaded and waits for review: it is approved
  // (with the new expiry date) or rejected (with a reason), not just reactivated.
  const isRenewalSubmitted =
    isSuspended &&
    d.suspensionCategory === "license-renewal" &&
    !!d.renewalSubmittedAt;

  btnApprove.style.display = isPending ? "block" : "none";
  btnReject.style.display = isPending ? "block" : "none";
  btnSuspend.style.display = isVerified && !isLockedOut ? "block" : "none";
  btnDeactivate.style.display = isVerified && !isLockedOut ? "block" : "none";
  btnRequestRenewal.style.display =
    isVerified && !isLockedOut ? "block" : "none";
  btnReactivate.style.display =
    isLockedOut && !isRenewalSubmitted ? "block" : "none";
  btnApproveRenewal.style.display = isRenewalSubmitted ? "block" : "none";
  btnRejectRenewal.style.display = isRenewalSubmitted ? "block" : "none";
  // A verified doctor's waiting credential update.
  const updateWaiting = hasPendingUpdate(d);
  btnApproveUpdate.style.display = updateWaiting ? "block" : "none";
  btnRejectUpdate.style.display = updateWaiting ? "block" : "none";
}

// ── Review panel ─────────────────────────────────────────────────────
function openReviewPanel(d, fromRefresh) {
  activeReviewUid = d.uid;

  // Viewing a doctor's ID documents is sensitive data access — record it
  // once per opening (not on live refreshes of an already-open panel).
  if (!fromRefresh) {
    writeAuditLog({
      activityType: "ADMIN_VIEWED_DOCUMENTS",
      category: "Data Access",
      description: `Opened verification documents of ${d.name}`,
      status: "Viewed",
      targetUid: d.uid,
      targetName: d.name,
    });
  }

  reviewNameEl.textContent = d.name;
  claimName.textContent = d.name;
  claimTitle.textContent = d.professionalTitle || "—";
  claimLicense.textContent = d.licenseExpiryDate
    ? `${d.licenseNumber} · expires ${new Date(d.licenseExpiryDate).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}`
    : d.licenseNumber;
  claimSpecialization.textContent = d.specialization;
  claimExperience.textContent = d.yearsOfExperience
    ? `${d.yearsOfExperience} ${d.yearsOfExperience === "1" ? "year" : "years"}`
    : "—";
  claimClinic.textContent = d.clinicAffiliation || "—";
  claimPhone.textContent = d.phone;
  claimEmail.textContent = d.email;

  // A verified doctor's waiting credential update: show the proposed
  // details (changes marked against the approved ones) and its documents.
  const upd = hasPendingUpdate(d) ? d.credentialUpdate : null;
  claimLabel.textContent = upd
    ? "Proposed details (changes marked)"
    : "Claimed details";
  documentsLabel.textContent = upd
    ? "Documents in the update"
    : "Submitted documents";
  if (upd) applyUpdateComparison(d, upd);

  activeDocs = buildDocumentList(
    upd
      ? { ...upd, supportingDocuments: docArray(upd.supportingDocuments) }
      : d,
  );
  renderDocGrid(activeDocs);

  // Decision history line.
  if (d.verificationStatus !== "Pending" && d.reviewedAt) {
    const when = new Date(d.reviewedAt).toLocaleString();
    let text = `Last reviewed by ${d.reviewedByEmail || "an admin"} on ${when} — marked ${displayLabel(d.verificationStatus)}.`;
    if (d.rejectionReason) text += ` Reason: "${d.rejectionReason}"`;
    decisionHistory.textContent = text;
    decisionHistory.style.display = "block";
  } else if (
    d.verificationStatus === "Pending" &&
    d.lastDecisionStatus &&
    d.reviewedAt
  ) {
    const when = new Date(d.reviewedAt).toLocaleString();
    let text = `Previously reviewed by ${d.reviewedByEmail || "an admin"} on ${when} — was marked ${displayLabel(d.lastDecisionStatus)}.`;
    if (d.lastDecisionStatus === "Rejected" && d.rejectionReason) {
      text += ` Reason: "${d.rejectionReason}"`;
    }
    text += ` Moved back to Pending for re-review.`;
    decisionHistory.textContent = text;
    decisionHistory.style.display = "block";
  } else {
    decisionHistory.style.display = "none";
  }
  if (upd) {
    const sent = upd.submittedAt
      ? new Date(upd.submittedAt).toLocaleString()
      : "an unknown date";
    const changed = listUpdateChanges(d, upd);
    decisionHistory.textContent =
      `Credential update sent on ${sent}. Changed: ${changed.length ? changed.join(", ") : "nothing detected"}. ` +
      "The doctor stays verified on the current details until you decide. Approving replaces them; rejecting keeps them.";
    decisionHistory.style.display = "block";
  }

  if (!fromRefresh) {
    activeReasonAction = null;
    applyReviewButtonsForState(d);
  } else if (!activeReasonAction) {
    applyReviewButtonsForState(d);
  }

  overlay.classList.add("visible");
  reviewPanel.classList.add("visible");
}

function closeReviewPanel() {
  overlay.classList.remove("visible");
  reviewPanel.classList.remove("visible");
  activeReviewUid = null;
  activeReasonAction = null;
}

reviewCloseBtn.addEventListener("click", closeReviewPanel);
overlay.addEventListener("click", () => {
  closeReviewPanel();
  closeDeactivationPanel();
  closeActivityDetail();
  closeLogoutConfirm();
  approveConfirmModal.classList.remove("visible");
  reactivateConfirmModal.classList.remove("visible");
});

// ── Document gallery + lightbox ─────────────────────────────────────
// ── Credential update comparison (approved details vs the proposal) ──
const UPDATE_FIELDS = [
  ["licenseNumber", "License number"],
  ["specialization", "Specialization"],
  ["professionalTitle", "Professional title"],
  ["yearsOfExperience", "Years of experience"],
  ["clinicAffiliation", "Clinic / hospital"],
  ["governmentIdType", "Government ID type"],
];

function sameValue(a, b) {
  return String(a ?? "").trim() === String(b ?? "").trim();
}

function listUpdateChanges(d, upd) {
  const changed = UPDATE_FIELDS.filter(([k]) => !sameValue(d[k], upd[k])).map(
    ([, label]) => label,
  );
  if (!sameValue(d.prcIdImageUrl, upd.prcIdImageUrl)) changed.push("PRC ID front");
  if (!sameValue(d.prcIdBackImageUrl, upd.prcIdBackImageUrl)) changed.push("PRC ID back");
  if (!sameValue(d.governmentIdImageUrl, upd.governmentIdImageUrl)) changed.push("Government ID");
  const urls = (list) =>
    docArray(list)
      .map((x) => x.downloadUrl || "")
      .sort()
      .join("|");
  if (urls(d.supportingDocuments) !== urls(upd.supportingDocuments)) {
    changed.push("Supporting documents");
  }
  return changed;
}

function showCompared(el, oldValue, newValue) {
  const shown = String(newValue ?? "").trim() || "—";
  if (sameValue(oldValue, newValue)) {
    el.textContent = shown;
    return;
  }
  el.innerHTML =
    `<span>${escapeHtml(shown)}</span>` +
    `<div style="font-size:11.5px;color:#b45309;margin-top:2px;font-family:inherit;">Changed · was ${escapeHtml(String(oldValue ?? "").trim() || "—")}</div>`;
}

function applyUpdateComparison(d, upd) {
  showCompared(claimTitle, d.professionalTitle, upd.professionalTitle);
  showCompared(claimLicense, d.licenseNumber, upd.licenseNumber);
  showCompared(claimSpecialization, d.specialization, upd.specialization);
  showCompared(claimExperience, d.yearsOfExperience, upd.yearsOfExperience);
  showCompared(claimClinic, d.clinicAffiliation, upd.clinicAffiliation);
}

function buildDocumentList(d) {
  const docs = [];
  if (d.prcIdImageUrl) {
    docs.push({ label: "PRC ID — Front", url: d.prcIdImageUrl });
  }
  if (d.prcIdBackImageUrl) {
    docs.push({ label: "PRC ID — Back", url: d.prcIdBackImageUrl });
  }
  if (d.governmentIdImageUrl) {
    docs.push({ label: "Government-issued ID", url: d.governmentIdImageUrl });
  }
  (d.supportingDocuments || []).forEach((doc, i) => {
    if (doc && doc.downloadUrl) {
      docs.push({
        label: doc.documentType || `Supporting document ${i + 1}`,
        url: doc.downloadUrl,
      });
    }
  });
  return docs;
}

function renderDocGrid(docs) {
  docGrid.innerHTML = "";

  if (docs.length === 0) {
    docGrid.innerHTML = `<div class="doc-empty">No documents submitted.</div>`;
    return;
  }

  docs.forEach((doc, index) => {
    const tile = document.createElement("button");
    tile.type = "button";
    tile.className = "doc-tile";
    tile.innerHTML = `
      <img src="${doc.url}" alt="${escapeHtml(doc.label)}" loading="lazy" />
      <span class="doc-tile-label">${escapeHtml(doc.label)}</span>
    `;
    tile.addEventListener("click", () => openLightbox(index));
    docGrid.appendChild(tile);
  });
}

function openLightbox(index) {
  if (!activeDocs.length) return;
  activeDocIndex = index;
  updateLightbox();
  lightbox.classList.add("visible");
}

function updateLightbox() {
  const doc = activeDocs[activeDocIndex];
  if (!doc) return;
  lightboxImg.src = doc.url;
  lightboxImg.alt = doc.label;
  lightboxCaption.textContent = `${doc.label} (${activeDocIndex + 1} of ${activeDocs.length})`;
  const hasMultiple = activeDocs.length > 1;
  lightboxPrev.style.display = hasMultiple ? "flex" : "none";
  lightboxNext.style.display = hasMultiple ? "flex" : "none";
}

function closeLightbox() {
  lightbox.classList.remove("visible");
}

function showPrevDoc() {
  if (!activeDocs.length) return;
  activeDocIndex = (activeDocIndex - 1 + activeDocs.length) % activeDocs.length;
  updateLightbox();
}

function showNextDoc() {
  if (!activeDocs.length) return;
  activeDocIndex = (activeDocIndex + 1) % activeDocs.length;
  updateLightbox();
}

lightboxClose.addEventListener("click", closeLightbox);
lightboxPrev.addEventListener("click", (e) => {
  e.stopPropagation();
  showPrevDoc();
});
lightboxNext.addEventListener("click", (e) => {
  e.stopPropagation();
  showNextDoc();
});
lightbox.addEventListener("click", (e) => {
  if (e.target === lightbox) closeLightbox();
});
document.addEventListener("keydown", (e) => {
  if (!lightbox.classList.contains("visible")) return;
  if (e.key === "Escape") closeLightbox();
  else if (e.key === "ArrowLeft") showPrevDoc();
  else if (e.key === "ArrowRight") showNextDoc();
});

// ── Approve — confirm step (parity with sign-out / suspend) ─────────
function openApproveModal(mode) {
  approveMode = mode;
  if (mode === "renewal") {
    approveModalTitle.textContent = "Approve this license renewal?";
    approveModalText.textContent =
      "Check the renewed PRC license first. Approving lifts the suspension, so the doctor gets full access again and is emailed that the account is reactivated.";
    approveExpiryLabel.textContent = "New PRC license expiry date";
  } else if (mode === "update") {
    approveModalTitle.textContent = "Approve this credential update?";
    approveModalText.textContent =
      "The doctor's details and documents are replaced by the ones in the update, and the specialization their patients see is updated. The doctor stays verified throughout.";
    approveExpiryLabel.textContent = "PRC license expiry date (check it on the license in the update)";
  } else {
    approveModalTitle.textContent = "Approve this doctor?";
    approveModalText.textContent =
      "They'll get full account access immediately - able to post consultations and connect with patients.";
    approveExpiryLabel.textContent = "PRC license expiry date";
  }
  approveExpiryInput.value = "";
  if (mode === "update") {
    const d = allDoctors.find((x) => x.uid === activeReviewUid);
    if (d && d.licenseExpiryDate) {
      const e = new Date(d.licenseExpiryDate);
      const pad = (n) => String(n).padStart(2, "0");
      approveExpiryInput.value = `${e.getFullYear()}-${pad(e.getMonth() + 1)}-${pad(e.getDate())}`;
    }
  }
  overlay.classList.add("visible");
  approveConfirmModal.classList.add("visible");
}

btnApprove.addEventListener("click", () => {
  if (!activeReviewUid) return;
  openApproveModal("verify");
});

btnApproveRenewal.addEventListener("click", () => {
  if (!activeReviewUid) return;
  openApproveModal("renewal");
});

btnRejectRenewal.addEventListener("click", () =>
  openReasonStep("reject-renewal"),
);

btnApproveUpdate.addEventListener("click", () => {
  if (!activeReviewUid) return;
  openApproveModal("update");
});

btnRejectUpdate.addEventListener("click", () =>
  openReasonStep("reject-update"),
);

approveCancelBtn.addEventListener("click", () => {
  overlay.classList.remove("visible");
  approveConfirmModal.classList.remove("visible");
});

approveConfirmBtn.addEventListener("click", async () => {
  const expiryStr = approveExpiryInput.value;
  if (!expiryStr) {
    showToast("Enter the PRC license expiry date to continue.", true);
    return;
  }
  const licenseExpiryDate = new Date(expiryStr + "T00:00:00").getTime();
  if (approveMode === "update") {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    if (licenseExpiryDate <= today.getTime()) {
      showToast(
        "The license expiry date must be after today. If the license in the update is expired, reject the update instead.",
        true,
      );
      return;
    }
    overlay.classList.remove("visible");
    approveConfirmModal.classList.remove("visible");
    await submitApproveUpdate(licenseExpiryDate);
    return;
  }
  if (approveMode === "renewal") {
    // A renewed license must still be valid; an expired date means the
    // upload isn't the renewed license, so it should be rejected instead.
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    if (licenseExpiryDate <= today.getTime()) {
      showToast(
        "The new expiry date must be after today. If the license is expired, reject the renewal instead.",
        true,
      );
      return;
    }
    overlay.classList.remove("visible");
    approveConfirmModal.classList.remove("visible");
    await submitApproveRenewal(licenseExpiryDate);
    return;
  }
  overlay.classList.remove("visible");
  approveConfirmModal.classList.remove("visible");
  await submitDecision("Verified", "", licenseExpiryDate);
});

// ── Shared reason step: Reject / Suspend / Move to Pending ──────────
const REASON_STEP_CONFIG = {
  reject: {
    label: "Reason (shown to the doctor)",
    placeholder:
      "e.g. Photo is blurry, license number doesn't match the name on record…",
    confirmText: "Confirm",
  },
  suspend: {
    label: "Reason for suspension (kept in the audit log, shown to the doctor)",
    placeholder: "e.g. Multiple patient complaints, license flagged by PRC…",
    confirmText: "Confirm suspension",
  },
  "request-renewal": {
    label: "Renewal note (kept in the audit log, shown to the doctor)",
    placeholder:
      "e.g. PRC license expired on [date] — please upload your renewed license.",
    confirmText: "Request renewal",
  },
  "reject-update": {
    label:
      "Why the update wasn't approved (shown to the doctor, who stays verified on the current details)",
    placeholder:
      "e.g. The new clinic can't be confirmed. Please add a certificate of employment from the clinic.",
    confirmText: "Reject update",
  },
  "reject-renewal": {
    label:
      "Why the renewed license wasn't accepted (shown to the doctor, who stays suspended and can upload again)",
    placeholder:
      "e.g. The photo is blurry and the expiry date can't be read. Please upload a clear photo of your renewed PRC ID.",
    confirmText: "Reject renewal",
  },
  deactivate: {
    label:
      "Admin-initiated deactivation — reason (shown to the doctor and kept in the audit log). Use this when the doctor can't access the app or request it themselves.",
    placeholder:
      "e.g. Doctor is hospitalized and asked the clinic to deactivate the account on their behalf…",
    confirmText: "Confirm deactivation",
  },
};

function openReasonStep(action) {
  activeReasonAction = action;
  const config = REASON_STEP_CONFIG[action];

  actionReasonLabel.textContent = config.label;
  actionReasonInput.placeholder = config.placeholder;
  actionReasonInput.value = "";
  if (
    action === "suspend" ||
    action === "request-renewal" ||
    action === "reject-renewal" ||
    action === "reject-update"
  ) {
    actionReasonInput.maxLength = SUSPEND_REASON_MAX_CHARS;
  } else {
    actionReasonInput.removeAttribute("maxlength");
  }
  showReasonError(null);
  btnConfirmAction.textContent = config.confirmText;

  actionReasonField.classList.add("visible");
  btnConfirmAction.style.display = "block";
  btnCancelAction.style.display = "block";
  btnApprove.style.display = "none";
  btnReject.style.display = "none";
  btnSuspend.style.display = "none";
  // Each reason step is its own workflow (suspend ≠ deactivate), so only
  // Cancel + that step's Confirm button may be visible while it's open.
  btnDeactivate.style.display = "none";
  btnReactivate.style.display = "none";
  btnRequestRenewal.style.display = "none";
  btnApproveRenewal.style.display = "none";
  btnRejectRenewal.style.display = "none";
  btnApproveUpdate.style.display = "none";
  btnRejectUpdate.style.display = "none";
  actionReasonInput.focus();
}

function closeReasonStep() {
  activeReasonAction = null;
  const d = allDoctors.find((x) => x.uid === activeReviewUid);
  if (d) applyReviewButtonsForState(d);
}

btnReject.addEventListener("click", () => openReasonStep("reject"));
btnSuspend.addEventListener("click", () => openReasonStep("suspend"));
btnDeactivate.addEventListener("click", async () => {
  const uid = activeReviewUid;
  if (!uid) return;
  btnDeactivate.disabled = true;
  try {
    const linked = await fetchLinkedPatients(uid);
    if (linked.length > 0) {
      showToast(linkedPatientsBlockMessage(linked.length), true);
      return;
    }
  } catch (err) {
    console.error(err);
    showToast(
      "Couldn't check linked patients, so deactivation is blocked. Try again.",
      true,
    );
    return;
  } finally {
    btnDeactivate.disabled = false;
  }
  if (activeReviewUid === uid) openReasonStep("deactivate");
});

function linkedPatientsBlockMessage(count) {
  return `Can't deactivate — this doctor still has ${count} active patient${count === 1 ? "" : "s"} linked. Patients must be unlinked or handed over first.`;
}
btnRequestRenewal.addEventListener("click", () =>
  openReasonStep("request-renewal"),
);
btnCancelAction.addEventListener("click", closeReasonStep);

// Suspension reasons are shown to the doctor and kept in the audit log, so
// they must actually explain the suspension — not "test", "..." or "asdf".
const SUSPEND_REASON_MIN_CHARS = 20;
const SUSPEND_REASON_MAX_CHARS = 500;
const SUSPEND_REASON_MIN_WORDS = 4;
const PLACEHOLDER_REASONS = new Set([
  "test", "testing", "na", "n/a", "none", "nothing", "no reason", "reason",
  "suspend", "suspended", "suspension", "asdf", "qwerty", "idk", "ok", "x",
]);

function validateSuspensionReason(reason) {
  if (!reason) return "Enter a reason for the suspension.";
  if (reason.length < SUSPEND_REASON_MIN_CHARS) {
    return `The reason is too short — explain why in at least ${SUSPEND_REASON_MIN_CHARS} characters.`;
  }
  if (reason.length > SUSPEND_REASON_MAX_CHARS) {
    return `Keep the reason under ${SUSPEND_REASON_MAX_CHARS} characters (currently ${reason.length}).`;
  }
  const words = reason.match(/[A-Za-zÀ-ÿ]{2,}/g) || [];
  if (words.length < SUSPEND_REASON_MIN_WORDS) {
    return `Describe the reason in at least ${SUSPEND_REASON_MIN_WORDS} words.`;
  }
  const letters = reason.replace(/[^A-Za-zÀ-ÿ]/g, "").toLowerCase();
  if (new Set(letters).size < 5) {
    return "The reason doesn't look like a real explanation. Describe what the doctor did.";
  }
  if (new Set(words.map((w) => w.toLowerCase())).size < 3) {
    return "The reason repeats the same words. Describe what the doctor did.";
  }
  const normalized = reason.toLowerCase().replace(/[^a-z/ ]/g, "").trim();
  if (PLACEHOLDER_REASONS.has(normalized)) {
    return "Enter the actual reason for the suspension, not a placeholder.";
  }
  return null;
}

const actionReasonError = document.createElement("div");
actionReasonError.id = "action-reason-error";
actionReasonError.setAttribute("role", "alert");
actionReasonError.style.cssText =
  "display:none;color:#b91c1c;font-size:12.5px;margin-top:6px;";
actionReasonInput.insertAdjacentElement("afterend", actionReasonError);

function showReasonError(message) {
  actionReasonError.textContent = message || "";
  actionReasonError.style.display = message ? "block" : "none";
  actionReasonInput.setAttribute("aria-invalid", message ? "true" : "false");
}

actionReasonInput.addEventListener("input", () => showReasonError(null));

btnConfirmAction.addEventListener("click", async () => {
  // Collapse runs of whitespace so the stored/displayed reason is clean.
  const reason = actionReasonInput.value.replace(/\s+/g, " ").trim();
  if (!reason) {
    showReasonError("Add a reason to continue.");
    showToast("Add a reason to continue.", true);
    return;
  }
  // Both actions put the account into "Suspended", so both need a real reason.
  if (
    activeReasonAction === "suspend" ||
    activeReasonAction === "request-renewal"
  ) {
    const error = validateSuspensionReason(reason);
    if (error) {
      showReasonError(error);
      showToast(error, true);
      actionReasonInput.focus();
      return;
    }
  }
  // The doctor reads this reason to fix the upload, so it must say what's wrong.
  if (
    activeReasonAction === "reject-renewal" ||
    activeReasonAction === "reject-update"
  ) {
    const words = reason.match(/[A-Za-zÀ-ÿ]{2,}/g) || [];
    if (reason.length < 15 || words.length < 3) {
      const error =
        "Explain what's wrong in a short sentence, so the doctor knows what to fix.";
      showReasonError(error);
      showToast(error, true);
      actionReasonInput.focus();
      return;
    }
  }
  showReasonError(null);
  if (activeReasonAction === "reject-update") {
    await submitRejectUpdate(reason);
  } else if (activeReasonAction === "reject-renewal") {
    await submitRejectRenewal(reason);
  } else if (activeReasonAction === "reject") {
    await submitDecision("Rejected", reason);
  } else if (activeReasonAction === "suspend") {
    await submitSuspend(reason);
  } else if (activeReasonAction === "request-renewal") {
    await submitRequestRenewal(reason);
  } else if (activeReasonAction === "deactivate") {
    await submitDeactivate(reason);
  }
});

async function submitDecision(status, reason, licenseExpiryDate) {
  const uid = activeReviewUid;
  approveConfirmBtn.disabled = true;
  btnConfirmAction.disabled = true;

  const payload = {
    verificationStatus: status,
    reviewedBy: currentAdminUid,
    reviewedByEmail: currentAdminEmail,
    reviewedAt: Date.now(),
    rejectionReason: status === "Rejected" ? reason : null,
    lastDecisionStatus: null,
    moveToPendingReason: null,
  };
  if (status === "Verified" && licenseExpiryDate) {
    payload.licenseExpiryDate = licenseExpiryDate;
  }

  try {
    const before = allDoctors.find((x) => x.uid === uid);
    await update(ref(db, uid), payload);
    await writeAuditLog({
      activityType:
        status === "Verified"
          ? "ADMIN_DOCTOR_APPROVED"
          : "ADMIN_DOCTOR_REJECTED",
      category: "Admin Action",
      description: `${status === "Verified" ? "Verified" : "Marked verification unsuccessful for"} ${before?.name || "doctor"}`,
      status: status === "Verified" ? "Verified" : displayLabel(status),
      severity: status === "Verified" ? "info" : "warning",
      targetUid: uid,
      targetName: before?.name || "",
      reason,
      changes: {
        verificationStatus: {
          from: before?.verificationStatus || "—",
          to: status,
        },
      },
    });
    showToast(
      status === "Verified"
        ? "Doctor approved."
        : "Marked as needing further verification — reason recorded.",
    );
    closeReviewPanel();
  } catch (err) {
    console.error(err);
    showToast(
      "Couldn't save this decision. Check your connection and try again.",
      true,
    );
  } finally {
    approveConfirmBtn.disabled = false;
    btnConfirmAction.disabled = false;
  }
}

// ── Credential update review: approve (copy the proposal in) or reject ──
async function submitApproveUpdate(licenseExpiryDate) {
  const uid = activeReviewUid;
  const doctor = allDoctors.find((d) => d.uid === uid);
  const upd = doctor && doctor.credentialUpdate;
  if (!doctor || !upd || upd.status !== "Pending") {
    showToast("This update is no longer waiting for review.", true);
    return;
  }

  approveConfirmBtn.disabled = true;
  try {
    const now = Date.now();
    const years =
      upd.yearsOfExperience === undefined || upd.yearsOfExperience === ""
        ? null
        : upd.yearsOfExperience;
    const docs = docArray(upd.supportingDocuments);
    const changes = {};
    UPDATE_FIELDS.forEach(([k]) => {
      if (!sameValue(doctor[k], upd[k])) {
        changes[k] = { from: doctor[k] || "—", to: upd[k] || "—" };
      }
    });

    // One multi-path update: the approved fields are replaced, the old ones
    // are kept in verificationHistory (same shape the apps write), and the
    // proposal is marked Approved.
    const paths = {
      [`${uid}/licenseNumber`]: upd.licenseNumber || doctor.licenseNumber,
      [`${uid}/prcNumber`]: upd.licenseNumber || doctor.licenseNumber,
      [`${uid}/specialization`]: upd.specialization || doctor.specialization,
      [`${uid}/professionalTitle`]: upd.professionalTitle || null,
      [`${uid}/yearsOfExperience`]: years,
      [`${uid}/clinicAffiliation`]: upd.clinicAffiliation || null,
      [`${uid}/prcIdImageUrl`]: upd.prcIdImageUrl || doctor.prcIdImageUrl || null,
      [`${uid}/prcIdBackImageUrl`]: upd.prcIdBackImageUrl || doctor.prcIdBackImageUrl || null,
      [`${uid}/governmentIdImageUrl`]: upd.governmentIdImageUrl || doctor.governmentIdImageUrl || null,
      [`${uid}/governmentIdType`]: upd.governmentIdType || doctor.governmentIdType || null,
      [`${uid}/supportingDocuments`]: docs.length ? docs : null,
      [`${uid}/licenseExpiryDate`]: licenseExpiryDate,
      [`${uid}/verificationHistory/${now}`]: {
        status: "Verified",
        reason: "Credential update approved",
        reviewedAt: doctor.reviewedAt || 0,
        licenseNumber: doctor.licenseNumber,
        specialization: doctor.specialization,
        professionalTitle: doctor.professionalTitle || "",
        yearsOfExperience: doctor.yearsOfExperience || "",
        clinicAffiliation: doctor.clinicAffiliation || "",
        prcIdImageUrl: doctor.prcIdImageUrl || "",
        prcIdBackImageUrl: doctor.prcIdBackImageUrl || "",
        governmentIdImageUrl: doctor.governmentIdImageUrl || "",
        governmentIdType: doctor.governmentIdType || "",
        supportingDocuments: doctor.supportingDocuments || [],
        archivedAt: now,
      },
      [`${uid}/credentialUpdate/status`]: "Approved",
      [`${uid}/credentialUpdate/reason`]: null,
      [`${uid}/credentialUpdate/reviewedBy`]: currentAdminUid,
      [`${uid}/credentialUpdate/reviewedByEmail`]: currentAdminEmail,
      [`${uid}/credentialUpdate/reviewedAt`]: now,
    };

    // Patients keep a copy of the doctor's specialization under
    // {patientId}/doctors/{doctorId}; update it only where that entry exists
    // (writing into a missing entry would create a fake link).
    const newSpec = upd.specialization || doctor.specialization;
    let patientsUpdated = 0;
    if (!sameValue(doctor.specialization, newSpec)) {
      const linked = await fetchLinkedPatients(uid);
      for (const [pid] of linked) {
        const entry = await get(ref(db, `${pid}/doctors/${uid}`));
        if (entry.exists()) {
          paths[`${pid}/doctors/${uid}/specialization`] = newSpec;
          patientsUpdated++;
        }
      }
    }

    await update(ref(db), paths);
    await writeAuditLog({
      activityType: "ADMIN_CREDENTIAL_UPDATE_APPROVED",
      category: "Admin Action",
      description: `Approved the credential update of ${doctor.name}`,
      status: "Update approved",
      severity: "info",
      targetUid: uid,
      targetName: doctor.name,
      reason: "",
      changes,
    });
    showToast(
      patientsUpdated
        ? `Update approved — details replaced and ${patientsUpdated} patient${patientsUpdated === 1 ? "" : "s"} updated.`
        : "Update approved — the doctor's details were replaced.",
    );
    closeReviewPanel();
  } catch (err) {
    console.error(err);
    showToast(
      "Couldn't approve this update. Check your connection and try again.",
      true,
    );
  } finally {
    approveConfirmBtn.disabled = false;
  }
}

async function submitRejectUpdate(reason) {
  const uid = activeReviewUid;
  const doctor = allDoctors.find((d) => d.uid === uid);
  if (!doctor || !hasPendingUpdate(doctor)) {
    showToast("This update is no longer waiting for review.", true);
    return;
  }

  btnConfirmAction.disabled = true;
  try {
    // The approved details and the Verified status don't change; the doctor
    // sees the reason on their profile and can send a corrected update.
    await update(ref(db, `${uid}/credentialUpdate`), {
      status: "Rejected",
      reason,
      reviewedBy: currentAdminUid,
      reviewedByEmail: currentAdminEmail,
      reviewedAt: Date.now(),
    });
    await writeAuditLog({
      activityType: "ADMIN_CREDENTIAL_UPDATE_REJECTED",
      category: "Admin Action",
      description: `Rejected the credential update of ${doctor.name}`,
      status: "Update rejected",
      severity: "warning",
      targetUid: uid,
      targetName: doctor.name,
      reason,
    });
    showToast("Update rejected — the doctor stays verified on the current details.");
    closeReviewPanel();
  } catch (err) {
    console.error(err);
    showToast(
      "Couldn't reject this update. Check your connection and try again.",
      true,
    );
  } finally {
    btnConfirmAction.disabled = false;
  }
}

// ── License renewal review: approve with the new expiry date, or reject ──
async function submitApproveRenewal(licenseExpiryDate) {
  const uid = activeReviewUid;
  const doctor = allDoctors.find((d) => d.uid === uid);
  if (!doctor) return;

  approveConfirmBtn.disabled = true;
  try {
    // accountStatus Suspended → Active also sends the existing
    // "account reactivated" email (onAccountStatusChange).
    await update(ref(db, uid), {
      accountStatus: "Active",
      suspensionReason: null,
      suspensionCategory: null,
      renewalSubmittedAt: null,
      licenseExpiryDate,
    });
    await writeAuditLog({
      activityType: "ADMIN_RENEWAL_APPROVED",
      category: "Admin Action",
      description: `Approved the license renewal of ${doctor.name}`,
      status: "Renewal approved",
      severity: "info",
      targetUid: uid,
      targetName: doctor.name,
      reason: "",
      changes: {
        accountStatus: { from: "Suspended", to: "Active" },
        licenseExpiryDate: {
          from: doctor.licenseExpiryDate
            ? new Date(doctor.licenseExpiryDate).toLocaleDateString()
            : "—",
          to: new Date(licenseExpiryDate).toLocaleDateString(),
        },
      },
    });
    showToast("Renewal approved — the doctor's account is active again.");
    closeReviewPanel();
  } catch (err) {
    console.error(err);
    showToast(
      "Couldn't approve this renewal. Check your connection and try again.",
      true,
    );
  } finally {
    approveConfirmBtn.disabled = false;
  }
}

async function submitRejectRenewal(reason) {
  const uid = activeReviewUid;
  const doctor = allDoctors.find((d) => d.uid === uid);
  if (!doctor) return;

  btnConfirmAction.disabled = true;
  try {
    // The account stays Suspended for license renewal. Clearing
    // renewalSubmittedAt moves the doctor back to "Awaiting Upload" and lets
    // them submit again; the renewal form shows suspensionReason to them.
    await update(ref(db, uid), {
      suspensionReason: `Your renewed license was not accepted: ${reason} Please upload your renewed PRC license again.`,
      renewalSubmittedAt: null,
    });
    await writeAuditLog({
      activityType: "ADMIN_RENEWAL_REJECTED",
      category: "Admin Action",
      description: `Rejected the license renewal of ${doctor.name}`,
      status: "Renewal rejected",
      severity: "warning",
      targetUid: uid,
      targetName: doctor.name,
      reason,
    });
    showToast(
      "Renewal rejected — the doctor stays suspended and can upload again.",
    );
    closeReviewPanel();
  } catch (err) {
    console.error(err);
    showToast(
      "Couldn't reject this renewal. Check your connection and try again.",
      true,
    );
  } finally {
    btnConfirmAction.disabled = false;
  }
}

async function submitRequestRenewal(reason) {
  const uid = activeReviewUid;
  const doctor = allDoctors.find((d) => d.uid === uid);
  if (!doctor) return;

  btnConfirmAction.disabled = true;

  try {
    await update(ref(db, uid), {
      accountStatus: "Suspended",
      suspensionReason: reason,
      suspensionCategory: "license-renewal",
    });
    await writeAuditLog({
      activityType: "ADMIN_REQUESTED_RENEWAL",
      category: "Admin Action",
      description: `Requested license renewal from ${doctor.name}`,
      status: "Renewal requested",
      severity: "warning",
      targetUid: uid,
      targetName: doctor.name,
      reason,
      changes: {
        accountStatus: {
          from: doctor.accountStatus || "Active",
          to: "Suspended",
        },
      },
    });
    showToast(
      "Renewal requested — account suspended until the doctor uploads an updated license.",
    );
    closeReviewPanel();
  } catch (err) {
    console.error(err);
    showToast(
      "Couldn't request renewal. Check your connection and try again.",
      true,
    );
  } finally {
    btnConfirmAction.disabled = false;
  }
}
// ── Suspend / Reactivate — a lever independent of verification ──────
async function submitSuspend(reason) {
  const uid = activeReviewUid;
  const doctor = allDoctors.find((d) => d.uid === uid);
  if (!doctor) return;

  btnConfirmAction.disabled = true;

  try {
    await update(ref(db, uid), {
      accountStatus: "Suspended",
      suspensionReason: reason,
    });
    await writeAuditLog({
      activityType: "ADMIN_DOCTOR_SUSPENDED",
      category: "Admin Action",
      description: `Suspended ${doctor.name}`,
      status: "Suspended",
      severity: "warning",
      targetUid: uid,
      targetName: doctor.name,
      reason,
      changes: {
        accountStatus: {
          from: doctor.accountStatus || "Active",
          to: "Suspended",
        },
      },
    });
    showToast("Doctor account suspended.");
    closeReviewPanel();
  } catch (err) {
    console.error(err);
    showToast(
      "Couldn't suspend this account. Check your connection and try again.",
      true,
    );
  } finally {
    btnConfirmAction.disabled = false;
  }
}
async function submitDeactivate(reason) {
  const uid = activeReviewUid;
  const doctor = allDoctors.find((d) => d.uid === uid);
  if (!doctor) return;

  btnConfirmAction.disabled = true;
  try {
    // Same linked-patient rule as doctor-initiated requests, re-checked at
    // the moment of the write.
    const linked = await fetchLinkedPatients(uid);
    if (linked.length > 0) {
      const msg = linkedPatientsBlockMessage(linked.length);
      showReasonError(msg);
      showToast(msg, true);
      return;
    }

    const now = Date.now();
    await update(ref(db, uid), {
      accountStatus: "Deactivated",
      "deactivationRequest/status": "Approved",
      "deactivationRequest/initiatedBy": "admin",
      "deactivationRequest/reason": reason,
      "deactivationRequest/requestedAt": now,
      "deactivationRequest/reviewedBy": currentAdminUid,
      "deactivationRequest/reviewedByEmail": currentAdminEmail,
      "deactivationRequest/reviewedAt": Date.now(),
      "deactivationRequest/adminNote": null,
      "deactivationRequest/returnDate": null,
    });
    await writeAuditLog({
      activityType: "ADMIN_DOCTOR_DEACTIVATED",
      category: "Admin Action",
      description: `Admin-initiated deactivation of ${doctor.name}`,
      status: "Deactivated",
      severity: "warning",
      targetUid: uid,
      targetName: doctor.name,
      reason,
      initiatedBy: "admin",
      initiatedByName: currentAdminEmail || "Admin",
      approvedByName: currentAdminEmail || "Admin",
      requestedAt: now,
      changes: {
        accountStatus: {
          from: doctor.accountStatus || "Active",
          to: "Deactivated",
        },
      },
    });
    showToast("Doctor account deactivated.");
    closeReviewPanel();
  } catch (err) {
    console.error(err);
    showToast(
      "Couldn't deactivate this account. Check your connection and try again.",
      true,
    );
  } finally {
    btnConfirmAction.disabled = false;
  }
}

btnReactivate.addEventListener("click", () => {
  if (!activeReviewUid) return;
  overlay.classList.add("visible");
  reactivateConfirmModal.classList.add("visible");
});

reactivateCancelBtn.addEventListener("click", () => {
  overlay.classList.remove("visible");
  reactivateConfirmModal.classList.remove("visible");
});

reactivateConfirmBtn.addEventListener("click", async () => {
  overlay.classList.remove("visible");
  reactivateConfirmModal.classList.remove("visible");
  await submitReactivate();
});

async function submitReactivate() {
  const uid = activeReviewUid;
  const doctor = allDoctors.find((d) => d.uid === uid);
  if (!doctor) return;

  reactivateConfirmBtn.disabled = true;

  // Record the real previous state (Suspended, or Deactivated) instead of
  // assuming it, so the log shows the actual "from → Active" transition.
  const previousStatus = doctor.accountStatus || "Suspended";
  const previousReason =
    previousStatus === "Suspended"
      ? doctor.suspensionReason || ""
      : doctor.deactivationRequest?.reason || "";

  try {
    await update(ref(db, uid), {
      accountStatus: "Active",
      suspensionReason: null,
      suspensionCategory: null,
      renewalSubmittedAt: null,
      "deactivationRequest/status": null,
      "deactivationRequest/returnDate": null,
    });
    await writeAuditLog({
      activityType: "ADMIN_DOCTOR_REACTIVATED",
      category: "Admin Action",
      description: `Reactivated ${doctor.name} (${previousStatus} → Active)`,
      status: "Reactivated",
      severity: "info",
      targetUid: uid,
      targetName: doctor.name,
      reason: previousReason
        ? `Lifted ${previousStatus.toLowerCase()} status. Original reason: ${previousReason}`
        : "",
      changes: { accountStatus: { from: previousStatus, to: "Active" } },
    });
    showToast("Doctor account reactivated.");
    closeReviewPanel();
  } catch (err) {
    console.error(err);
    showToast(
      "Couldn't reactivate this account. Check your connection and try again.",
      true,
    );
  } finally {
    reactivateConfirmBtn.disabled = false;
  }
}

// ── Toast ────────────────────────────────────────────────────────────
let toastTimer = null;
function showToast(message, isError) {
  toast.textContent = message;
  toast.classList.toggle("error", !!isError);
  toast.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("visible"), 3200);
}

// ── Utility ──────────────────────────────────────────────────────────
function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str;
  return div.innerHTML;
}
