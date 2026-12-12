import { Suspense } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import './App.css';
import { ProfileProvider } from './contexts/ProfileContext.jsx';
import { AuthProvider, useAuth } from './contexts/AuthContext';
import { getToken } from './api/index.js';
import { AuthOverlay } from './components/auth/AuthOverlay.jsx';
import { ThemeProvider } from './contexts/ThemeContext.jsx';
import { RouteErrorBoundary } from './components/RouteBoundary.jsx';
import {
	StudentLoginPage,
	FacultyLoginPage,
	AdminLoginPage,
	ResetPasswordPage,
	LandingPage,
	StudentLayout,
	FacultyLayout,
	AdminLayout,
	DashboardPage,
	UploadPage,
	ActivitiesPage,
	PortfolioPage,
	ProfilePage,
	CodingPage,
	ResumeAnalyzerPage,
	AIChatPage,
	CertificatesPage,
	StudentOdPage,
	DeveloperDashboard,
	StudentPlacementDashboard,
	StudentEvents,
	StudentSupportPage,
	FacultyDashboard,
	FacultyApprovals,
	FacultyStudents,
	FacultyStudent360,
	FacultyOdApprovals,
	FacultySupportPage,
	AdminDashboard,
	AdminAdvisors,
	AdminAnalytics,
	AdminPlacementDashboard,
	AdminEvents,
	AdminAnnouncements,
	AdminTalentDiscovery,
	AdminSupportPage,
	AboutUsPage,
	ContactUsPage,
	PrivacyPolicyPage,
	TermsPage,
	CookiePolicyPage,
	FaqPage,
	SupportPage,
} from './routes/routeRegistry.js';

const PageLoader = () => (
	<div className="min-h-screen p-6" style={{ background: 'var(--bg-dark)', color: 'var(--text-primary)' }}>
		<div className="mx-auto grid max-w-6xl gap-4 md:grid-cols-[220px_1fr]">
			<div className="hidden rounded-xl border p-4 md:block" style={{ background: 'var(--surface-card)', borderColor: 'var(--border-color)' }}>
				<div className="skeleton h-8 w-32 mb-8" />
				<div className="space-y-3">
					{Array.from({ length: 6 }).map((_, index) => <div key={index} className="skeleton h-10 w-full" />)}
				</div>
			</div>
			<div className="space-y-4">
				<div className="skeleton h-16 w-full" />
				<div className="grid gap-4 md:grid-cols-4">
					{Array.from({ length: 4 }).map((_, index) => <div key={index} className="skeleton h-28 w-full" />)}
				</div>
				<div className="grid gap-4 md:grid-cols-2">
					<div className="skeleton h-72 w-full" />
					<div className="skeleton h-72 w-full" />
				</div>
			</div>
		</div>
	</div>
);

const getDashboardPath = (role) => {
	if (role === 'student') return '/student/dashboard';
	if (role === 'faculty') return '/faculty';
	if (role === 'admin') return '/admin';
	return '/login/student';
};

const ProtectedRoute = ({ children, allowedRoles }) => {
	const { user, loading } = useAuth();

	if (loading && !user && getToken()) {
		return <PageLoader />;
	}
	
	if (!user) {
		return <Navigate to="/login/student" replace />;
	}

	const isAllowed = allowedRoles.includes(user.role);

	if (!user.role || !isAllowed) {
		return <Navigate to={getDashboardPath(user.role)} replace />;
	}
	
	return <>{children}</>;
}

export default function App() {
	return (
		<ThemeProvider>
			<AuthProvider>
				<ProfileProvider>
					<BrowserRouter useTransitions={false}>
						<RouteErrorBoundary>
							<Suspense fallback={<PageLoader />}>
							<Routes>
								<Route path="/" element={<LandingPage />} />
								<Route path="/landing" element={<LandingPage />} />
								<Route path="/about" element={<AboutUsPage />} />
								<Route path="/contact" element={<ContactUsPage />} />
								<Route path="/privacy" element={<PrivacyPolicyPage />} />
								<Route path="/terms" element={<TermsPage />} />
								<Route path="/cookies" element={<CookiePolicyPage />} />
								<Route path="/faq" element={<FaqPage />} />
								<Route path="/support" element={<SupportPage />} />
								<Route path="/reset-password" element={<ResetPasswordPage />} />
								<Route path="/login" element={<AuthOverlay />}>
									<Route index element={<Navigate to="/login/student" replace />} />
									<Route path="student" element={<StudentLoginPage presentation="modal" />} />
									<Route path="faculty" element={<FacultyLoginPage presentation="modal" />} />
									<Route path="admin" element={<AdminLoginPage presentation="modal" />} />
								</Route>
								<Route path="/student" element={
									<ProtectedRoute allowedRoles={['student']}>
										<StudentLayout />
									</ProtectedRoute>
								}>
									<Route index element={<DashboardPage />} />
									<Route path="dashboard" element={<DashboardPage />} />
									<Route path="upload" element={<UploadPage />} />
									<Route path="activities" element={<ActivitiesPage />} />
									<Route path="portfolio" element={<PortfolioPage />} />
									<Route path="profile" element={<ProfilePage />} />
									<Route path="coding" element={<CodingPage />} />
									<Route path="resume" element={<ResumeAnalyzerPage />} />
									<Route path="resume/:id" element={<ResumeAnalyzerPage />} />
									<Route path="resume-analyzer" element={<ResumeAnalyzerPage />} />
									<Route path="developer" element={<DeveloperDashboard />} />
									<Route path="certificates" element={<CertificatesPage />} />
									<Route path="ai-chat" element={<AIChatPage />} />
									<Route path="od" element={<StudentOdPage />} />
									<Route path="placements" element={<StudentPlacementDashboard />} />
									<Route path="events" element={<StudentEvents />} />
									{/* V2: Student support ticket portal */}
									<Route path="support" element={<StudentSupportPage />} />
								</Route>

								<Route path="/faculty" element={
									<ProtectedRoute allowedRoles={['faculty']}>
										<FacultyLayout />
									</ProtectedRoute>
								}>
									<Route index element={<FacultyDashboard />} />
									<Route path="approvals" element={<FacultyApprovals />} />
									<Route path="students" element={<FacultyStudents />} />
									<Route path="mentor" element={<FacultyStudent360 />} />
									<Route path="od-approvals" element={<FacultyOdApprovals />} />
									{/* V2: Faculty support ticket view */}
									<Route path="support" element={<FacultySupportPage />} />
								</Route>

								<Route path="/admin" element={
									<ProtectedRoute allowedRoles={['admin']}>
										<AdminLayout />
									</ProtectedRoute>
								}>
									<Route index element={<AdminDashboard />} />
									<Route path="approvals" element={<FacultyApprovals />} />
									<Route path="analytics" element={<AdminAnalytics />} />
									<Route path="placements" element={<AdminPlacementDashboard />} />
									<Route path="events" element={<AdminEvents />} />
									<Route path="announcements" element={<AdminAnnouncements />} />
									<Route path="talent-discovery" element={<AdminTalentDiscovery />} />
									<Route path="advisors" element={<AdminAdvisors />} />
									{/* V2: Admin support ticket management */}
									<Route path="support" element={<AdminSupportPage />} />
								</Route>



								<Route path="*" element={<Navigate to="/" replace />} />
							</Routes>
						</Suspense>
						</RouteErrorBoundary>
					</BrowserRouter>
				</ProfileProvider>
			</AuthProvider>
		</ThemeProvider>
	);
}
