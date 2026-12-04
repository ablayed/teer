import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const SAFE_ACTION_MODULES = new Set(['@/lib/actions/safe-action', '../actions/safe-action']);
const SERVICE_ROLE_NAME =
  /service.?role|adminSupabase|adminclient|createSupabaseAdmin|createAdminClient|createStorageAdmin|createProtectedSupabaseClient|createServiceRole/i;
const SCOPE_HELPER =
  /^(getRequestStoreId|getMerchantAccountIdForActor|getMerchantAccountForUser|getCurrentMember|requireMemberShopAccess|resolveShopContext)$/;
const AUTHORIZATION_HELPERS = new Set(['actionClient', 'authActionClient', 'requireRole']);
const ROUTE_CONTRACTS = {
  'app/api/assistant/chat/route.ts#POST': [
    'Authenticated merchant member; conversation must remain bound to session tenant/user.',
    null,
    [
      'app/api/assistant/chat/route.ts:51',
      'lib/ia/server-context.ts',
      'supabase/migrations/0040_phase8_ia_assistant.sql',
    ],
  ],
  'app/api/cron/keep-alive/route.ts#GET': [
    'Cron-only probe; exact CRON_SECRET bearer comparison before service-role client.',
    'Public network route, guarded by configured cron bearer secret.',
    ['app/api/cron/keep-alive/route.ts:9'],
  ],
  'app/api/cron/shopify-pcd-retention/route.ts#GET': [
    'Cron-only PCD retention; constant-time CRON_SECRET check before privileged work.',
    'Public network route, guarded by configured cron bearer secret.',
    ['app/api/cron/shopify-pcd-retention/route.ts:53'],
  ],
  'app/api/cron/shopify-reconcile/route.ts#GET': [
    'Cron-only Shopify reconciliation; CRON_SECRET comparison before service-role work.',
    'Public network route, guarded by configured cron bearer secret.',
    ['app/api/cron/shopify-reconcile/route.ts:25'],
  ],
  'app/api/cron/shopify-webhook-retry/route.ts#GET': [
    'Cron-only webhook replay; CRON_SECRET comparison before service-role work.',
    'Public network route, guarded by configured cron bearer secret.',
    ['app/api/cron/shopify-webhook-retry/route.ts:21'],
  ],
  'app/api/internal/shopify-webhook-sweep/route.ts#POST': [
    'QStash signature over raw body and expected URL before service-role use.',
    'Public network route, guarded by valid QStash signature.',
    ['app/api/internal/shopify-webhook-sweep/route.ts:21'],
  ],
  'app/api/orders/search/route.ts#GET': [
    'Authenticated member search scoped to accessible shop and permitted role.',
    null,
    ['app/api/orders/search/route.ts:27'],
  ],
  'app/api/orders/search/route.ts#POST': [
    'Authenticated member search scoped to accessible shop and permitted role.',
    null,
    ['app/api/orders/search/route.ts:105'],
  ],
  'app/api/rapport/route.tsx#GET': [
    'Authenticated member export with recent-auth, merchant/shop authorization, quota and bounded export.',
    null,
    ['app/api/rapport/route.tsx:64'],
  ],
  'app/api/shopify/callback/route.ts#GET': [
    'Public OAuth callback; signed state, HMAC, nonce/domain and app ownership before credential writes.',
    'OAuth provider callback has no application session by design.',
    ['app/api/shopify/callback/route.ts:136'],
  ],
  'app/api/shopify/dsar/[artifactId]/download/route.ts#GET': [
    'Authenticated recent session, one-shot artifact authorization, merchant/shop binding and quota before private Storage read.',
    null,
    ['app/api/shopify/dsar/[artifactId]/download/route.ts:25'],
  ],
  'app/api/shopify/dsar/[artifactId]/route.ts#GET': [
    'Authenticated recent session, artifact-to-shop/merchant authorization and quota before issuing download grant.',
    null,
    ['app/api/shopify/dsar/[artifactId]/route.ts:21'],
  ],
  'app/api/shopify/embedded/install/route.ts#GET': [
    'Authenticated Shopify member; domain and app label resolve to an accessible installation.',
    null,
    ['app/api/shopify/embedded/install/route.ts:32'],
  ],
  'app/api/shopify/embedded/session/route.ts#GET': [
    'Valid Shopify session token; exact app audience, host/shop identity and pending-link intent.',
    'App Bridge signed bearer replaces application cookie.',
    ['app/api/shopify/embedded/session/route.ts:82'],
  ],
  'app/api/shopify/entry/[appLabel]/route.ts#GET': [
    'Public OAuth entry; app allowlist, signed state, nonce and bounded shop identity before redirect.',
    'Public entry allows installation without an existing session.',
    ['app/api/shopify/entry/[appLabel]/route.ts:64'],
  ],
  'app/api/shopify/ingest/[token]/route.ts#POST': [
    'Opaque per-shop token, app binding, HMAC and signed shop-domain agreement before webhook processing.',
    'Webhook has no app cookie; opaque token plus signature is the caller identity.',
    [
      'app/api/shopify/ingest/[token]/route.ts:154',
      'tests/e2e/shopify-ingest-token-endpoint.spec.ts',
    ],
  ],
  'app/api/shopify/install/route.ts#GET': [
    'Authenticated owner/manager; merchant membership, installation state and OAuth state/nonce before redirect.',
    null,
    ['app/api/shopify/install/route.ts:45'],
  ],
  'app/api/shopify/webhooks/route.ts#POST': [
    'Valid Shopify HMAC and app/shop/domain identity before webhook event processing.',
    'Shopify delivery cannot carry app cookie; HMAC identifies caller.',
    ['app/api/shopify/webhooks/route.ts:298'],
  ],
  'app/api/woocommerce/callback/route.ts#POST': [
    'One-time callback intent/state, bounded strict payload, remote identity and merchant binding before credential persistence.',
    'WooCommerce callback has no app session; callback intent correlates the flow.',
    ['app/api/woocommerce/callback/route.ts:103'],
  ],
  'app/api/woocommerce/webhooks/[token]/route.ts#POST': [
    'Opaque per-connection token and WooCommerce signature resolved against connection before order persistence.',
    'Webhook has no app cookie; token plus HMAC identifies caller.',
    ['app/api/woocommerce/webhooks/[token]/route.ts:116'],
  ],
  'app/auth/callback/route.ts#GET': [
    'Single-use auth code exchange and allowlisted redirect path.',
    'Email confirmation and recovery links precede app session.',
    ['app/auth/callback/route.ts:34', 'tests/rls/pwd-reset-recovery-flow.rls.test.ts:264'],
  ],
  'app/monitoring/route.ts#POST': [
    'Configured DSN allowlist, bounded envelope and fixed upstream; no app data access.',
    'Browser telemetry tunnel is intentionally public.',
    ['app/monitoring/route.ts:13'],
  ],
};

function normalize(file) {
  return file.split(path.sep).join('/');
}

function walkFiles(directory) {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return walkFiles(full);
    return /\.(ts|tsx)$/.test(entry.name) && !/\.d\.ts$/.test(entry.name) ? [full] : [];
  });
}

function getCallName(expression) {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  if (
    ts.isElementAccessExpression(expression) &&
    ts.isStringLiteral(expression.argumentExpression)
  ) {
    return expression.argumentExpression.text;
  }
  return null;
}

function collectCalls(node, calls) {
  if (ts.isCallExpression(node)) {
    const name = getCallName(node.expression);
    if (name) calls.add(name);
  }
  ts.forEachChild(node, (child) => collectCalls(child, calls));
}

function isExported(node) {
  return Boolean(node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword));
}

function hasUseServerDirective(sourceFile) {
  for (const statement of sourceFile.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) break;
    if (statement.expression.text === 'use server') return true;
  }
  return false;
}

function importedBindings(sourceFile) {
  const bindings = new Map();
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue;
    const moduleName = statement.moduleSpecifier.text;
    const clause = statement.importClause;
    if (!clause) continue;
    if (clause.name) bindings.set(clause.name.text, { moduleName, imported: 'default' });
    if (!clause.namedBindings) continue;
    if (ts.isNamespaceImport(clause.namedBindings)) {
      bindings.set(clause.namedBindings.name.text, { moduleName, imported: '*' });
    } else {
      for (const element of clause.namedBindings.elements) {
        bindings.set(element.name.text, {
          moduleName,
          imported: element.propertyName?.text ?? element.name.text,
        });
      }
    }
  }
  return bindings;
}

function wrapperEvidence(initializer, bindings) {
  const found = [];
  function visit(node) {
    if (ts.isIdentifier(node)) {
      const binding = bindings.get(node.text);
      if (
        binding &&
        SAFE_ACTION_MODULES.has(binding.moduleName) &&
        ['actionClient', 'authActionClient'].includes(binding.imported)
      ) {
        found.push({ kind: binding.imported, roles: [] });
      }
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const binding = bindings.get(node.expression.text);
      if (
        binding &&
        SAFE_ACTION_MODULES.has(binding.moduleName) &&
        ['actionClient', 'authActionClient', 'requireRole'].includes(binding.imported)
      ) {
        found.push({
          kind: binding.imported,
          roles:
            binding.imported === 'requireRole'
              ? node.arguments.filter(ts.isStringLiteral).map((argument) => argument.text)
              : [],
        });
      }
    }
    ts.forEachChild(node, visit);
  }
  if (initializer) visit(initializer);
  const order = ['requireRole', 'authActionClient', 'actionClient'];
  return found.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind))[0] ?? null;
}

function sourceMechanisms(node, bindings) {
  const calls = new Set();
  collectCalls(node, calls);
  const imports = [...bindings.entries()].map(([local, binding]) => ({ local, ...binding }));
  const serviceRole = imports.filter(({ local, imported, moduleName }) =>
    SERVICE_ROLE_NAME.test(`${local} ${imported} ${moduleName}`),
  );
  const privilegedCalls = [...calls].filter((name) => SERVICE_ROLE_NAME.test(name));
  const shopScopeCalls = [...calls].filter((name) => SCOPE_HELPER.test(name));
  const authCalls = [...calls].filter((name) =>
    /getUser|requireUser|authenticate|verify.*(hmac|signature|token)|hasValidCronSecret|requireRole|assert.*(access|member|role)/i.test(
      name,
    ),
  );
  const callSites = [];
  const trustedVariables = new Set();
  function collectTrustedVariables(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      let initializer = node.initializer;
      while (
        ts.isAwaitExpression(initializer) ||
        ts.isParenthesizedExpression(initializer) ||
        ts.isAsExpression(initializer) ||
        ts.isTypeAssertionExpression(initializer)
      ) {
        initializer = initializer.expression;
      }
      const name = ts.isCallExpression(initializer) ? getCallName(initializer.expression) : null;
      if (name && SCOPE_HELPER.test(name)) trustedVariables.add(node.name.text);
    }
    ts.forEachChild(node, collectTrustedVariables);
  }
  collectTrustedVariables(node);
  const trustedFilters = [];
  const isTrustedValue = (input) => {
    let value = input;
    while (
      ts.isAwaitExpression(value) ||
      ts.isParenthesizedExpression(value) ||
      ts.isAsExpression(value) ||
      ts.isTypeAssertionExpression(value)
    ) {
      value = value.expression;
    }
    const text = value.getText();
    return (
      /\bctx\.member\.(merchantAccountId|merchant_account_id)\b/.test(text) ||
      /\bctx\.shopId\b/.test(text) ||
      (ts.isIdentifier(value) && trustedVariables.has(value.text)) ||
      (ts.isCallExpression(value) &&
        /^(getRequestStoreId|requireMemberShopAccess|resolveShopContext)$/.test(
          getCallName(value.expression) ?? '',
        ))
    );
  };
  function visit(node) {
    if (ts.isCallExpression(node)) {
      const name = getCallName(node.expression);
      if (name && ['eq', 'is', 'in', 'rpc'].includes(name) && node.arguments.length > 0) {
        const first = node.arguments[0];
        if (
          ts.isStringLiteral(first) &&
          /^(shop_id|merchant_account_id|shopId|merchantAccountId)$/.test(first.text)
        ) {
          const line = node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1;
          callSites.push({ kind: name, column: first.text, line });
          if (node.arguments[1] && isTrustedValue(node.arguments[1])) {
            trustedFilters.push({ kind: name, column: first.text, line });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(node);
  return {
    calls: [...calls].sort(),
    authCalls: authCalls.sort(),
    shopScopeCalls: shopScopeCalls.sort(),
    shopScopeCallSites: callSites,
    trustedScopeFilters: trustedFilters,
    serviceRole: serviceRole.map(({ local, imported, moduleName }) => ({
      local,
      imported,
      moduleName,
    })),
    privilegedCalls,
  };
}

function fingerprint(node) {
  const printed = ts
    .createPrinter({ removeComments: true })
    .printNode(ts.EmitHint.Unspecified, node, node.getSourceFile());
  return createHash('sha256').update(printed).digest('hex');
}

function exportedVariableSurfaces(statement, sourceFile, relativePath, bindings) {
  const surfaces = [];
  for (const declaration of statement.declarationList.declarations) {
    if (!ts.isIdentifier(declaration.name)) continue;
    const wrapper = wrapperEvidence(declaration.initializer, bindings);
    const mechanisms = sourceMechanisms(declaration.initializer ?? statement, bindings);
    surfaces.push({
      id: `${relativePath}#${declaration.name.text}`,
      file: relativePath,
      name: declaration.name.text,
      kind: 'server-action',
      line: sourceFile.getLineAndCharacterOfPosition(declaration.getStart()).line + 1,
      wrapper: wrapper?.kind ?? 'unwrapped',
      allowedRoles: wrapper?.roles ?? [],
      astFingerprint: fingerprint(declaration),
      ...mechanisms,
    });
  }
  return surfaces;
}

function exportedFunctionSurface(statement, sourceFile, relativePath, bindings, kind) {
  const name = statement.name?.text;
  const mechanisms = sourceMechanisms(statement, bindings);
  return {
    id: `${relativePath}#${name}`,
    file: relativePath,
    name,
    kind,
    line: sourceFile.getLineAndCharacterOfPosition(statement.getStart()).line + 1,
    wrapper: kind === 'server-action' ? 'unwrapped' : null,
    allowedRoles: [],
    astFingerprint: fingerprint(statement),
    ...mechanisms,
  };
}

export function analyzeSource(sourceText, fileName = 'synthetic.ts') {
  const sourceFile = ts.createSourceFile(
    fileName,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const relativePath = normalize(fileName);
  const bindings = importedBindings(sourceFile);
  const serverModule = hasUseServerDirective(sourceFile);
  const routeModule = /(^|\/)app\/.*\/route\.(ts|tsx)$/.test(`/${relativePath}`);
  const surfaces = [];

  for (const statement of sourceFile.statements) {
    if (!isExported(statement)) continue;
    if (serverModule && ts.isFunctionDeclaration(statement) && statement.name) {
      surfaces.push(
        exportedFunctionSurface(statement, sourceFile, relativePath, bindings, 'server-action'),
      );
    } else if (serverModule && ts.isVariableStatement(statement)) {
      surfaces.push(...exportedVariableSurfaces(statement, sourceFile, relativePath, bindings));
    } else if (
      routeModule &&
      ts.isFunctionDeclaration(statement) &&
      statement.name &&
      HTTP_METHODS.has(statement.name.text)
    ) {
      surfaces.push(
        exportedFunctionSurface(statement, sourceFile, relativePath, bindings, 'route-handler'),
      );
    }
  }
  return surfaces;
}

export function analyzeDirectory(rootDirectory) {
  const root = path.resolve(rootDirectory);
  const appRoot = path.join(root, 'app');
  const actionRoot = path.join(root, 'lib', 'actions');
  const files = [...new Set([...walkFiles(appRoot), ...walkFiles(actionRoot)])];
  return files
    .flatMap((file) => {
      const relativePath = normalize(path.relative(root, file));
      const source = fs.readFileSync(file, 'utf8');
      return analyzeSource(source, relativePath);
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

export function analyzeScopeHelpers(rootDirectory) {
  const root = path.resolve(rootDirectory);
  const helperNames = new Set([
    ...SCOPE_HELPER.source.replace(/^\^\(/, '').replace(/\)\$$/, '').split('|'),
    ...AUTHORIZATION_HELPERS,
  ]);
  return walkFiles(path.join(root, 'lib'))
    .flatMap((file) => {
      const source = fs.readFileSync(file, 'utf8');
      const sourceFile = ts.createSourceFile(
        file,
        source,
        ts.ScriptTarget.Latest,
        true,
        file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      );
      return sourceFile.statements.flatMap((statement) => {
        let name;
        let node;
        if (ts.isFunctionDeclaration(statement) && statement.name) {
          name = statement.name.text;
          node = statement;
        } else if (ts.isVariableStatement(statement)) {
          const declaration = statement.declarationList.declarations.find(
            (item) => ts.isIdentifier(item.name) && helperNames.has(item.name.text),
          );
          if (declaration) {
            name = declaration.name.text;
            node = declaration;
          }
        }
        if (!name || !node || !helperNames.has(name)) return [];
        return [
          {
            id: `${normalize(path.relative(root, file))}#${name}`,
            line: sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1,
            astFingerprint: fingerprint(node),
          },
        ];
      });
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

export function structuralAuthorization(surface) {
  const routeGate = surface.authCalls.find((name) =>
    /getUser|requireUser|authenticate|verify.*(hmac|signature|token)|hasValidCronSecret|assert.*(access|member|role)/i.test(
      name,
    ),
  );
  const access =
    surface.kind === 'server-action'
      ? surface.wrapper === 'requireRole'
        ? 'membership-and-role'
        : surface.wrapper === 'authActionClient'
          ? 'authenticated'
          : surface.wrapper === 'actionClient'
            ? 'public-auth-flow'
            : surface.authCalls.length
              ? 'custom-auth-evidence'
              : 'unverified'
      : routeGate
        ? `route-gate:${routeGate}`
        : 'unverified';
  const resourceScope = surface.shopScopeCallSites.length
    ? 'query-filter-evidence'
    : surface.shopScopeCalls.length
      ? 'scoping-helper-evidence'
      : 'unverified';
  return {
    access,
    resourceScope,
    tenantScope: surface.trustedScopeFilters.some(
      (filter) => filter.column === 'merchant_account_id',
    )
      ? 'trusted-membership-source'
      : 'unverified',
    shopScope: surface.trustedScopeFilters.some((filter) => filter.column === 'shop_id')
      ? 'trusted-accessible-shop-source'
      : surface.shopScopeCallSites.some((filter) => filter.column === 'shop_id')
        ? 'client-or-unverified-shop-input'
        : 'unverified',
    privilegedOperations: [
      ...new Set([...surface.privilegedCalls, ...surface.serviceRole.map((item) => item.local)]),
    ].sort(),
  };
}

export function buildContractInventory(inventory, scopeHelpers = [], serviceRoleEntries = []) {
  const serviceRoleFiles = new Set(serviceRoleEntries.map((entry) => entry.file));
  const routeIds = inventory
    .filter((surface) => surface.kind === 'route-handler')
    .map((surface) => surface.id);
  const missingRoutes = routeIds.filter((id) => !ROUTE_CONTRACTS[id]);
  const staleRoutes = Object.keys(ROUTE_CONTRACTS).filter((id) => !routeIds.includes(id));
  if (missingRoutes.length || staleRoutes.length) {
    throw new Error(
      `Route contract registry mismatch. Missing: ${missingRoutes.join(', ') || 'none'}; stale: ${staleRoutes.join(', ') || 'none'}`,
    );
  }
  return {
    schemaVersion: 1,
    generatedBy: 'scripts/a2-structural-inventory.mjs',
    limits: [
      'requireRole proves authentication, membership and listed role only; it does not prove shop or resource isolation.',
      'Query filters and helper names are structural signals, not proof of argument provenance, SQL/RLS behavior, or runtime refusal.',
      'STRUCTURALLY VERIFIED means the named structural signals exist; PENDING means source and existing tests do not jointly prove the complete access contract.',
      'Every exported server action and HTTP route handler is fingerprinted; changing a surface requires reviewing and refreshing its entry.',
    ],
    scopeHelpers,
    surfaces: inventory.map((surface) => {
      const authorization = structuralAuthorization(surface);
      const publicAuth = surface.kind === 'server-action' && surface.wrapper === 'actionClient';
      const requiresShopScope = surface.shopScopeCallSites.some(
        (filter) => filter.column === 'shop_id',
      );
      const roleAndScope =
        surface.kind === 'server-action' &&
        surface.wrapper === 'requireRole' &&
        surface.trustedScopeFilters.some(
          (filter) => filter.column === 'merchant_account_id' || filter.column === 'shop_id',
        ) &&
        (!requiresShopScope ||
          surface.trustedScopeFilters.some((filter) => filter.column === 'shop_id'));
      const status = publicAuth || roleAndScope ? 'STRUCTURALLY VERIFIED' : 'PENDING';
      let contract;
      if (publicAuth)
        contract =
          'Public authentication flow; its operation is intentionally reachable before a session exists.';
      else if (surface.wrapper === 'requireRole')
        contract = `Authenticated merchant member with role ${surface.allowedRoles.join('|')}; tenant scope ${authorization.tenantScope}; shop scope ${authorization.shopScope}.`;
      else if (surface.wrapper === 'authActionClient')
        contract =
          'Authenticated user; role and tenant/resource isolation require separate evidence.';
      else if (surface.kind === 'route-handler') contract = ROUTE_CONTRACTS[surface.id][0];
      else
        contract = `Exported server function with no recognized Safe Action wrapper; detected access: ${authorization.access}.`;
      const evidence = [`${surface.file}:${surface.line}`];
      if (surface.shopScopeCallSites.length) {
        for (const site of surface.shopScopeCallSites)
          evidence.push(`${surface.file}:${site.line} (${site.column} ${site.kind})`);
      }
      if (surface.privilegedCalls.length)
        evidence.push(
          `${surface.file}:${surface.line} (privileged operation: ${surface.privilegedCalls.join(', ')})`,
        );
      if (serviceRoleFiles.has(surface.file))
        evidence.push(`${surface.file} (documented service-role module boundary)`);
      return {
        id: surface.id,
        kind: surface.kind,
        astFingerprint: surface.astFingerprint,
        status,
        contract,
        exception: surface.kind === 'route-handler' ? ROUTE_CONTRACTS[surface.id][1] : null,
        contractProof: surface.kind === 'route-handler' ? ROUTE_CONTRACTS[surface.id][2] : [],
        evidence: [...new Set(evidence)],
        detectedAccess: authorization.access,
        detectedResourceScope: authorization.resourceScope,
        allowedRoles: surface.allowedRoles,
        privilegedOperations: [
          ...authorization.privilegedOperations,
          ...(serviceRoleFiles.has(surface.file)
            ? ['documented module-level service-role boundary']
            : []),
        ],
      };
    }),
  };
}

export function assertPendingSurfacesAreReviewed(inventory, reviewedPendingIds) {
  if (
    !Array.isArray(reviewedPendingIds) ||
    reviewedPendingIds.some((id) => typeof id !== 'string')
  ) {
    throw new Error('A2 pending baseline must be an array of surface IDs.');
  }
  if (new Set(reviewedPendingIds).size !== reviewedPendingIds.length) {
    throw new Error('A2 pending baseline contains duplicate surface IDs.');
  }
  const reviewed = new Set(reviewedPendingIds);
  const pending = inventory
    .filter((surface) => surface.status === 'PENDING')
    .map((surface) => surface.id);
  const unreviewed = pending.filter((id) => !reviewed.has(id));
  const noLongerPending = [...reviewed].filter((id) => !pending.includes(id));
  if (unreviewed.length || noLongerPending.length) {
    throw new Error(
      `A2 pending baseline drift; add new PENDING surfaces and explicitly remove qualified surfaces. New: ${unreviewed.join(', ') || 'none'}; no longer PENDING: ${noLongerPending.join(', ') || 'none'}`,
    );
  }
  return { pendingCount: pending.length, unreviewed };
}

function printSummary(inventory) {
  const actions = inventory.filter((surface) => surface.kind === 'server-action');
  const routes = inventory.filter((surface) => surface.kind === 'route-handler');
  const count = (items, key, value) => items.filter((item) => item[key] === value).length;
  console.log(
    `AST inventory: ${actions.length} exported server actions; ${routes.length} HTTP route handlers.`,
  );
  console.log(
    `Actions: requireRole=${count(actions, 'wrapper', 'requireRole')}, authActionClient=${count(actions, 'wrapper', 'authActionClient')}, actionClient=${count(actions, 'wrapper', 'actionClient')}, unwrapped=${count(actions, 'wrapper', 'unwrapped')}.`,
  );
  console.log(
    `Routes with detected auth/signature/secret calls: ${routes.filter((route) => route.authCalls.length).length}; service-role references: ${inventory.filter((surface) => surface.serviceRole.length || surface.privilegedCalls.length).length}.`,
  );
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
) {
  const root = process.argv[2] ?? process.cwd();
  const inventory = analyzeDirectory(root);
  const scopeHelpers = analyzeScopeHelpers(root);
  const serviceRoleEntries = JSON.parse(
    fs.readFileSync(path.join(root, 'supabase', 'security', 'service-role-inventory.json'), 'utf8'),
  );
  const contractFile = path.join(root, 'docs', 'security', 'a2-structural-contracts.json');
  if (process.argv.includes('--write-contracts')) {
    fs.writeFileSync(
      contractFile,
      `${JSON.stringify(buildContractInventory(inventory, scopeHelpers, serviceRoleEntries), null, 2)}\n`,
    );
    console.log(`Updated ${path.relative(root, contractFile)} (${inventory.length} surfaces).`);
    process.exit(0);
  }
  if (process.argv.includes('--check-contracts')) {
    const expected = JSON.parse(fs.readFileSync(contractFile, 'utf8'));
    const actual = buildContractInventory(inventory, scopeHelpers, serviceRoleEntries);
    if (JSON.stringify(expected) !== JSON.stringify(actual)) {
      console.error(
        'A2 structural inventory drift: review every changed surface and update docs/security/a2-structural-contracts.json.',
      );
      process.exit(1);
    }
    const pendingBaselineFile = path.join(
      root,
      'docs',
      'security',
      'a2-pending-review-baseline.json',
    );
    const pendingBaseline = JSON.parse(fs.readFileSync(pendingBaselineFile, 'utf8'));
    try {
      assertPendingSurfacesAreReviewed(actual.surfaces, pendingBaseline.reviewedPendingIds);
    } catch (error) {
      console.error(error.message);
      process.exit(1);
    }
    const pending = actual.surfaces.filter((surface) => surface.status === 'PENDING');
    console.log(
      `A2 structural inventory matches: ${actual.surfaces.length} surfaces; ${pending.length} remain PENDING.`,
    );
    process.exit(0);
  }
  printSummary(inventory);
  if (process.argv.includes('--json')) console.log(JSON.stringify(inventory, null, 2));
}
