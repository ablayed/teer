export interface AnalyzedSurface {
  id: string;
  file: string;
  name: string;
  kind: 'server-action' | 'route-handler';
  line: number;
  wrapper: string | null;
  allowedRoles: string[];
  trustedScopeFilters: Array<{ kind: string; column: string; line: number }>;
}

export function analyzeSource(sourceText: string, fileName?: string): AnalyzedSurface[];
export function analyzeScopeHelpers(
  rootDirectory: string,
): Array<{ id: string; line: number; astFingerprint: string }>;
export function structuralAuthorization(surface: AnalyzedSurface): {
  access: string;
  resourceScope: string;
  tenantScope: string;
  shopScope: string;
  privilegedOperations: string[];
};
export function assertPendingSurfacesAreReviewed(
  inventory: Array<{ id: string; status: string }>,
  reviewedPendingIds: string[],
): { pendingCount: number; unreviewed: string[] };
