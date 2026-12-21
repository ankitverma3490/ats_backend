export const AVATAR_COLORS = ['#236B57', '#1D5CC6', '#6D4AFF', '#172B40', '#B4690E'];

export const DEFAULT_ONBOARDING_ITEMS = [
  'Aadhaar Card',
  'PAN Card',
  'Educational Documents',
  'Previous Employment Documents',
  'Bank Details',
  'Photograph',
];

export function getInitials(name = '') {
  const parts = String(name).trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'AG';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

export function mapStageToDashboardStatus(stage) {
  switch (stage) {
    case 'Applied':
      return 'Applied';
    case 'Shortlisted':
      return 'Shortlisted';
    case 'Scheduled for Interview':
    case 'Interviewed':
    case 'Second Round':
    case 'Exercise / Task':
      return 'Interview';
    case 'Offer Letter':
      return 'Offered';
    case 'Acceptance':
    case 'Onboarding':
      return 'Selected';
    case 'Rejected':
      return 'Rejected';
    case 'Withdrawn':
    case 'On Hold':
    case 'No Show':
      return 'Screening';
    default:
      return 'Applied';
  }
}

export function mapStageToNotificationEvent(stage) {
  switch (stage) {
    case 'Shortlisted':
      return 'Candidate Shortlisted';
    case 'Scheduled for Interview':
    case 'Second Round':
      return 'Interview Scheduled';
    case 'Offer Letter':
      return 'Offer Released';
    case 'Acceptance':
      return 'Offer Accepted';
    case 'Onboarding':
      return 'Onboarding Started';
    default:
      return null;
  }
}

export function getRoleLabel(role) {
  switch (role) {
    case 'super_admin':
    case 'master_admin':
      return 'Super Admin';
    case 'hr_manager':
    case 'hr_head':
      return 'HR Manager';
    case 'hr_executive':
    case 'internal_recruiter':
      return 'HR Executive / Recruiter';
    case 'franchise_manager':
    case 'franchise_recruiter':
      return 'Franchise Manager';
    default:
      return 'ATS Employee';
  }
}

export function summarizeAtsModulePermissions(atsPermissions = {}) {
  const modules = Object.values(atsPermissions || {});
  return {
    view: modules.some((m) => m?.view),
    create: modules.some((m) => m?.create),
    edit: modules.some((m) => m?.edit),
  };
}

export function getDefaultAtsPermissionsForRole(role) {
  const allModules = [
    'dashboard',
    'jobs',
    'candidates',
    'pipeline',
    'interviews',
    'forms',
    'offers',
    'onboarding',
    'notifications',
    'reports',
    'settings',
  ];

  const full = {};
  const standard = {};
  allModules.forEach((key) => {
    full[key] = { view: true, create: true, edit: true, delete: true };
    standard[key] = {
      view: true,
      create: key !== 'settings' && key !== 'reports',
      edit: key !== 'settings' && key !== 'reports',
      delete: false,
    };
  });

  if (role === 'super_admin' || role === 'master_admin') return full;
  if (role === 'hr_manager' || role === 'hr_head') {
    const mgr = { ...full };
    allModules.forEach((key) => {
      mgr[key] = { view: true, create: true, edit: true, delete: false };
    });
    return mgr;
  }
  return standard;
}
