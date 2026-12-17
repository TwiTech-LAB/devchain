import { lazy, Suspense } from 'react';
import { ReviewsPageSkeleton } from './ReviewsPageSkeleton';

/**
 * Lazy-loaded ReviewsPage component.
 * This enables code-splitting so react-diff-view and other heavy
 * dependencies are only loaded when the user navigates to reviews.
 */
export const LazyReviewsPage = lazy(() =>
  import('./ReviewsPage').then((module) => ({
    default: module.ReviewsPage,
  })),
);

/**
 * Preload function to trigger loading the ReviewsPage chunk.
 * Call this on hover to eliminate loading delay on click.
 */
let preloadPromise: Promise<unknown> | null = null;

export function preloadReviewsPage(): void {
  if (!preloadPromise) {
    preloadPromise = import('./ReviewsPage');
  }
}

export { ReviewsPageSkeleton };

/**
 * Wrapped component with Suspense boundary.
 * Use this in the router for automatic loading state handling.
 */
export function ReviewsPageWithSuspense() {
  return (
    <Suspense fallback={<ReviewsPageSkeleton />}>
      <LazyReviewsPage />
    </Suspense>
  );
}
