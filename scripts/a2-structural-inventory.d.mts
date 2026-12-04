export interface StructuralSurface {
  id: string;
  file: string;
  kind: string;
  name: string;
  wrapper: string | null;
  allowedRoles: string[];
  astFingerprint: string;
  calls: string[];
  authCalls: string[];
  privilegedCalls: string[];
  shopScopeCalls: string[];
  shopScopeCallSites: Array<{ kind: string; column: string; line: number }>;
  trustedScopeFilters: Array<{ kind: string; column: string; line: number }>;
  serviceRole: Array<{ local: string; imported: string; moduleName: string }>;
  line: number;
}

export interface StructuralAuthorization {
  access: string;
  resourceScope: string;
  tenantScope: string;
  shopScope: string;
  privilegedOperations: string[];
}

export function analyzeSource(source: string, path: string): StructuralSurface[];
export function analyzeScopeHelpers(rootDirectory: string): Array<{
  id: string;
  line: number;
  astFingerprint: string;
}>;
export function structuralAuthorization(surface: StructuralSurface): StructuralAuthorization;
