import { Fragment, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ChevronRight } from 'lucide-react';
import { cn } from '@/ui/lib/utils';

export interface BreadcrumbItem {
  label: string;
  href?: string;
}

interface BreadcrumbsProps {
  items: BreadcrumbItem[];
  className?: string;
  currentAsHeading?: boolean;
  currentHeading?: ReactNode;
}

export function Breadcrumbs({
  items,
  className,
  currentAsHeading = false,
  currentHeading,
}: BreadcrumbsProps) {
  function renderLabel(item: BreadcrumbItem, isLast: boolean) {
    if (item.href && !isLast) {
      return (
        <Link
          to={item.href}
          className="text-muted-foreground hover:text-foreground transition-colors"
        >
          {item.label}
        </Link>
      );
    }
    if (isLast && currentAsHeading) {
      return (
        <h1 className="text-lg font-semibold text-foreground" aria-current="page">
          {currentHeading ?? item.label}
        </h1>
      );
    }
    return (
      <span
        className={cn(isLast ? 'text-foreground font-medium' : 'text-muted-foreground')}
        aria-current={isLast ? 'page' : undefined}
      >
        {item.label}
      </span>
    );
  }

  return (
    <nav aria-label="Breadcrumb" className={cn('flex items-center gap-2 text-sm', className)}>
      <ol className="flex items-center gap-2">
        {items.map((item, index) => {
          const isLast = index === items.length - 1;

          return (
            <Fragment key={index}>
              <li className="flex items-center gap-2">{renderLabel(item, isLast)}</li>
              {!isLast && (
                <ChevronRight className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
              )}
            </Fragment>
          );
        })}
      </ol>
    </nav>
  );
}
