import { Skeleton } from '@/ui/components/ui/skeleton';

export function ReviewsPageSkeleton() {
  return (
    <div className="flex flex-col h-full">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Skeleton className="h-10 w-56" />
        <Skeleton className="h-10 w-36" />
        <Skeleton className="h-10 w-52" />
        <Skeleton className="ml-auto h-9 w-20" />
      </div>
      {/* Panels skeleton */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        <div className="w-64 border-r p-4 space-y-2">
          {Array.from({ length: 5 }).map((_, i) => (
            <Skeleton key={i} className="h-8 w-full" />
          ))}
        </div>
        <div className="flex-1 p-4">
          <Skeleton className="h-full w-full" />
        </div>
        <div className="w-80 border-l p-4 space-y-2">
          <Skeleton className="h-6 w-24 mb-4" />
          {Array.from({ length: 3 }).map((_, i) => (
            <Skeleton key={i} className="h-16 w-full" />
          ))}
        </div>
      </div>
    </div>
  );
}
