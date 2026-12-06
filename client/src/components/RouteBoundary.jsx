import { Component, Suspense } from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { isChunkLoadError } from '../utils/routeLoader.js';

export function RouteContentSkeleton({ label = 'Loading view...' }) {
  return (
    <div className="space-y-6" data-testid="route-loading-skeleton" aria-busy="true" aria-label={label}>
      <div className="space-y-2">
        <div className="skeleton h-8 w-56 rounded-lg" />
        <div className="skeleton h-4 w-80 max-w-full rounded" />
      </div>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="skeleton h-28 rounded-xl" />
        <div className="skeleton h-28 rounded-xl" />
        <div className="skeleton h-28 rounded-xl" />
      </div>
      <div className="skeleton h-64 w-full rounded-xl" />
    </div>
  );
}

class RouteErrorBoundaryInner extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null, retryAttempt: 0 };
    this.handleRetry = this.handleRetry.bind(this);
    this.handleHardReload = this.handleHardReload.bind(this);
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidUpdate(prevProps) {
    if (this.props.resetKey !== prevProps.resetKey && this.state.error) {
      this.setState({ error: null });
    }
  }

  handleRetry() {
    this.setState((prev) => ({ error: null, retryAttempt: prev.retryAttempt + 1 }));
  }

  handleHardReload() {
    window.location.reload();
  }

  render() {
    if (this.state.error) {
      const chunkFailed = isChunkLoadError(this.state.error);
      return (
        <div
          role="alert"
          data-testid="route-error-fallback"
          className="card p-6 max-w-xl mx-auto my-6 space-y-4 border"
          style={{ borderColor: 'color-mix(in srgb, var(--danger-color) 40%, var(--border-color))' }}
        >
          <div className="flex items-start gap-3">
            <AlertTriangle className="shrink-0 mt-0.5" size={22} style={{ color: 'var(--danger-color)' }} />
            <div className="space-y-1">
              <h2 className="text-lg font-bold" style={{ color: 'var(--text-primary)' }}>
                {chunkFailed ? 'Unable to load this view' : 'Something went wrong while loading this page'}
              </h2>
              <p className="text-sm subtle">
                {chunkFailed
                  ? 'A page module failed to download cleanly (this can happen on unstable connections or right after a new deployment).'
                  : 'An unexpected rendering issue occurred. You can retry without losing your current session.'}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap gap-3">
            <button type="button" onClick={this.handleRetry} className="btn btn-primary inline-flex items-center gap-2">
              <RefreshCw size={15} />
              Retry View
            </button>
            <button type="button" onClick={this.handleHardReload} className="btn btn-outline">
              Reload App
            </button>
          </div>
        </div>
      );
    }

    return <div key={this.state.retryAttempt}>{this.props.children}</div>;
  }
}

export function RouteErrorBoundary({ children, resetKey }) {
  return (
    <RouteErrorBoundaryInner resetKey={resetKey}>
      {children}
    </RouteErrorBoundaryInner>
  );
}

export function RouteOutlet({ skeletonLabel = 'Loading page...', fallback = null }) {
  const location = useLocation();
  const routeKey = `${location.pathname}${location.search}`;
  return (
    <RouteErrorBoundary resetKey={routeKey}>
      <Suspense key={routeKey} fallback={fallback || <RouteContentSkeleton label={skeletonLabel} />}>
        <Outlet />
      </Suspense>
    </RouteErrorBoundary>
  );
}
