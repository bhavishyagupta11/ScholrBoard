import { useEffect } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { X } from 'lucide-react';
import { LandingPage, prefetchRoleRoutes, prefetchRoutePath } from '../../routes/routeRegistry.js';
import { RouteOutlet } from '../RouteBoundary.jsx';
import { scheduleIdlePrefetch } from '../../utils/routeLoader.js';

const roles = ['student', 'faculty', 'admin'];

export function AuthOverlay() {
  const navigate = useNavigate();
  const location = useLocation();
  const activeRole = roles.find((role) => location.pathname.endsWith(`/${role}`)) || 'student';

  useEffect(() => scheduleIdlePrefetch(() => prefetchRoleRoutes('public')), []);

  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const handleKeyDown = (event) => {
      if (event.key === 'Escape') navigate('/');
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [navigate]);

  return (
    <div className="auth-overlay-page">
      <div className="auth-overlay-background" aria-hidden="true" inert="" />

      <div
        className="auth-overlay-backdrop"
        onMouseDown={() => navigate('/')}
        onMouseEnter={() => LandingPage.preload?.()}
      >
        <section
          className="auth-overlay-dialog"
          role="dialog"
          aria-modal="true"
          aria-label={`${activeRole} authentication`}
          onMouseDown={(event) => event.stopPropagation()}
        >
          <div className="auth-overlay-toolbar">
            <div>
              <p className="auth-overlay-eyebrow">Choose your portal</p>
              <h1 className="auth-overlay-title">
                {activeRole.charAt(0).toUpperCase() + activeRole.slice(1)} access
              </h1>
            </div>
            <button
              type="button"
              className="auth-overlay-close"
              onClick={() => navigate('/')}
              onMouseEnter={() => LandingPage.preload?.()}
              onFocus={() => LandingPage.preload?.()}
              aria-label="Close authentication"
            >
              <X size={20} />
            </button>
          </div>

          <nav className="auth-role-tabs" aria-label="Choose login role">
            {roles.map((role) => (
              <Link
                key={role}
                to={`/login/${role}`}
                onMouseEnter={() => prefetchRoutePath(`/login/${role}`)}
                onFocus={() => prefetchRoutePath(`/login/${role}`)}
                className={`auth-role-tab ${activeRole === role ? 'auth-role-tab-active' : ''}`}
              >
                {role}
              </Link>
            ))}
          </nav>

          <div className="auth-overlay-content">
            <RouteOutlet
              skeletonLabel="Loading sign in form..."
              fallback={(
                <div className="space-y-4 py-4">
                  <div className="skeleton h-6 w-40 rounded" />
                  <div className="skeleton h-10 w-full rounded-lg" />
                  <div className="skeleton h-10 w-full rounded-lg" />
                  <div className="skeleton h-10 w-full rounded-lg" />
                </div>
              )}
            />
          </div>
        </section>
      </div>
    </div>
  );
}
