import { lazyWithPreload } from '../utils/routeLoader.js';
import { StudentLoginPage } from '../pages/auth/StudentLoginPage';
import { FacultyLoginPage } from '../pages/auth/FacultyLoginPage';
import { AdminLoginPage } from '../pages/auth/AdminLoginPage';

const withPreloadCompat = (Component) => {
  Component.preload = () => Promise.resolve(Component);
  return Component;
};

export {
  StudentLoginPage,
  FacultyLoginPage,
  AdminLoginPage,
};
withPreloadCompat(StudentLoginPage);
withPreloadCompat(FacultyLoginPage);
withPreloadCompat(AdminLoginPage);
export const ResetPasswordPage = lazyWithPreload(() => import('../pages/auth/ResetPasswordPage.jsx').then((m) => ({ default: m.ResetPasswordPage })));
export const LandingPage = lazyWithPreload(() => import('../pages/LandingPage.jsx').then((m) => ({ default: m.LandingPage })));

export const StudentLayout = lazyWithPreload(() => import('../layouts/StudentLayout.jsx').then((m) => ({ default: m.StudentLayout })));
export const FacultyLayout = lazyWithPreload(() => import('../layouts/FacultyLayout.jsx').then((m) => ({ default: m.FacultyLayout })));
export const AdminLayout = lazyWithPreload(() => import('../layouts/AdminLayout.jsx').then((m) => ({ default: m.AdminLayout })));

export const DashboardPage = lazyWithPreload(() => import('../pages/DashboardPage.jsx').then((m) => ({ default: m.DashboardPage })));
export const UploadPage = lazyWithPreload(() => import('../pages/UploadPage.jsx').then((m) => ({ default: m.UploadPage })));
export const ActivitiesPage = lazyWithPreload(() => import('../pages/ActivitiesPage.jsx').then((m) => ({ default: m.ActivitiesPage })));
export const PortfolioPage = lazyWithPreload(() => import('../pages/PortfolioPage.jsx').then((m) => ({ default: m.PortfolioPage })));
export const ProfilePage = lazyWithPreload(() => import('../pages/ProfilePage.jsx').then((m) => ({ default: m.ProfilePage })));
export const CodingPage = lazyWithPreload(() => import('../pages/CodingPage.jsx').then((m) => ({ default: m.CodingPage })));
export const ResumeAnalyzerPage = lazyWithPreload(() => import('../pages/ResumeAnalyzerPage.jsx').then((m) => ({ default: m.ResumeAnalyzerPage })));
export const AIChatPage = lazyWithPreload(() => import('../pages/AIChatPage.jsx').then((m) => ({ default: m.AIChatPage })));
export const CertificatesPage = lazyWithPreload(() => import('../pages/CertificatesPage.jsx').then((m) => ({ default: m.CertificatesPage })));
export const StudentOdPage = lazyWithPreload(() => import('../pages/StudentOdPage.jsx').then((m) => ({ default: m.StudentOdPage })));
export const DeveloperDashboard = lazyWithPreload(() => import('../pages/DeveloperDashboard.jsx').then((m) => ({ default: m.DeveloperDashboard })));
export const StudentPlacementDashboard = lazyWithPreload(() => import('../pages/StudentPlacementDashboard.jsx').then((m) => ({ default: m.StudentPlacementDashboard })));
export const StudentEvents = lazyWithPreload(() => import('../pages/StudentEvents.jsx').then((m) => ({ default: m.StudentEvents })));
export const StudentSupportPage = lazyWithPreload(() => import('../pages/StudentSupportPage.jsx').then((m) => ({ default: m.StudentSupportPage })));

export const FacultyDashboard = lazyWithPreload(() => import('../pages/FacultyDashboard.jsx').then((m) => ({ default: m.FacultyDashboard })));
export const FacultyApprovals = lazyWithPreload(() => import('../pages/FacultyApprovals.jsx').then((m) => ({ default: m.FacultyApprovals })));
export const FacultyStudents = lazyWithPreload(() => import('../pages/FacultyStudents.jsx').then((m) => ({ default: m.FacultyStudents })));
export const FacultyStudent360 = lazyWithPreload(() => import('../pages/FacultyStudent360.jsx').then((m) => ({ default: m.FacultyStudent360 })));
export const FacultyOdApprovals = lazyWithPreload(() => import('../pages/FacultyOdApprovals.jsx').then((m) => ({ default: m.FacultyOdApprovals })));
export const FacultySupportPage = lazyWithPreload(() => import('../pages/FacultySupportPage.jsx').then((m) => ({ default: m.FacultySupportPage })));

export const AdminDashboard = lazyWithPreload(() => import('../pages/AdminDashboard.jsx').then((m) => ({ default: m.AdminDashboard })));
export const AdminAdvisors = lazyWithPreload(() => import('../pages/AdminAdvisors.jsx').then((m) => ({ default: m.AdminAdvisors })));
export const AdminAnalytics = lazyWithPreload(() => import('../pages/AdminAnalytics.jsx').then((m) => ({ default: m.AdminAnalytics })));
export const AdminPlacementDashboard = lazyWithPreload(() => import('../pages/AdminPlacementDashboard.jsx').then((m) => ({ default: m.AdminPlacementDashboard })));
export const AdminEvents = lazyWithPreload(() => import('../pages/AdminEvents.jsx').then((m) => ({ default: m.AdminEvents })));
export const AdminAnnouncements = lazyWithPreload(() => import('../pages/AdminAnnouncements.jsx').then((m) => ({ default: m.AdminAnnouncements })));
export const AdminTalentDiscovery = lazyWithPreload(() => import('../pages/AdminTalentDiscovery.jsx').then((m) => ({ default: m.AdminTalentDiscovery })));
export const AdminSupportPage = lazyWithPreload(() => import('../pages/AdminSupportPage.jsx').then((m) => ({ default: m.AdminSupportPage })));

export const AboutUsPage = lazyWithPreload(() => import('../pages/info/AboutUsPage.jsx').then((m) => ({ default: m.AboutUsPage })));
export const ContactUsPage = lazyWithPreload(() => import('../pages/info/ContactUsPage.jsx').then((m) => ({ default: m.ContactUsPage })));
export const PrivacyPolicyPage = lazyWithPreload(() => import('../pages/info/PrivacyPolicyPage.jsx').then((m) => ({ default: m.PrivacyPolicyPage })));
export const TermsPage = lazyWithPreload(() => import('../pages/info/TermsPage.jsx').then((m) => ({ default: m.TermsPage })));
export const CookiePolicyPage = lazyWithPreload(() => import('../pages/info/CookiePolicyPage.jsx').then((m) => ({ default: m.CookiePolicyPage })));
export const FaqPage = lazyWithPreload(() => import('../pages/info/FaqPage.jsx').then((m) => ({ default: m.FaqPage })));
export const SupportPage = lazyWithPreload(() => import('../pages/info/SupportPage.jsx').then((m) => ({ default: m.SupportPage })));

const PATH_PRELOADERS = {
  '/': [LandingPage],
  '/landing': [LandingPage],
  '/about': [AboutUsPage],
  '/contact': [ContactUsPage],
  '/privacy': [PrivacyPolicyPage],
  '/terms': [TermsPage],
  '/cookies': [CookiePolicyPage],
  '/faq': [FaqPage],
  '/support': [SupportPage],
  '/reset-password': [ResetPasswordPage],
  '/login': [StudentLoginPage],
  '/login/student': [StudentLoginPage],
  '/login/faculty': [FacultyLoginPage],
  '/login/admin': [AdminLoginPage],

  '/student': [StudentLayout, DashboardPage],
  '/student/dashboard': [DashboardPage],
  '/student/activities': [ActivitiesPage],
  '/student/upload': [UploadPage],
  '/student/portfolio': [PortfolioPage],
  '/student/profile': [ProfilePage],
  '/student/coding': [CodingPage],
  '/student/developer': [DeveloperDashboard],
  '/student/resume': [ResumeAnalyzerPage],
  '/student/resume-analyzer': [ResumeAnalyzerPage],
  '/student/certificates': [CertificatesPage],
  '/student/od': [StudentOdPage],
  '/student/placements': [StudentPlacementDashboard],
  '/student/events': [StudentEvents],
  '/student/ai-chat': [AIChatPage],
  '/student/support': [StudentSupportPage],

  '/faculty': [FacultyDashboard],
  '/faculty/approvals': [FacultyApprovals],
  '/faculty/students': [FacultyStudents],
  '/faculty/mentor': [FacultyStudent360],
  '/faculty/od-approvals': [FacultyOdApprovals],
  '/faculty/support': [FacultySupportPage],

  '/admin': [AdminDashboard],
  '/admin/approvals': [FacultyApprovals],
  '/admin/analytics': [AdminAnalytics],
  '/admin/placements': [AdminPlacementDashboard],
  '/admin/events': [AdminEvents],
  '/admin/announcements': [AdminAnnouncements],
  '/admin/talent-discovery': [AdminTalentDiscovery],
  '/admin/advisors': [AdminAdvisors],
  '/admin/support': [AdminSupportPage],
};

const ROLE_PRELOADERS = {
  public: [StudentLoginPage, FacultyLoginPage, AdminLoginPage],
  student: [
    DashboardPage,
    CertificatesPage,
    StudentPlacementDashboard,
    ActivitiesPage,
  ],
  faculty: [
    FacultyDashboard,
    FacultyApprovals,
    FacultyOdApprovals,
  ],
  admin: [
    AdminDashboard,
    FacultyApprovals,
    AdminAdvisors,
  ],
};

export function prefetchRoutePath(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return;
  const cleanPath = rawPath.split('?')[0].split('#')[0].replace(/\/+$/, '') || '/';
  let loaders = PATH_PRELOADERS[cleanPath];
  if (!loaders && cleanPath.startsWith('/student/resume/')) {
    loaders = [ResumeAnalyzerPage];
  }
  if (!loaders) return;
  for (const loader of loaders) {
    loader?.preload?.();
  }
}

export function prefetchRoleRoutes(role) {
  const loaders = ROLE_PRELOADERS[role] || [];
  for (const loader of loaders) {
    loader?.preload?.();
  }
}
