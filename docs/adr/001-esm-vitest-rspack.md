# ADR-001: ESM + Vitest + Rspack

## Status

Accepted

## Context

NestJS 12 introduces official support for ESM (ECMAScript Modules) and the Rspack builder. We need to decide on the module system, testing framework, and build tool for the Bkdash ERP monorepo.

### Forces at Play

**Technical:**
- ESM is the future of JavaScript and Node.js
- Modern tooling (Vite, Rspack) is optimized for ESM
- Vitest offers better performance than Jest and native ESM support
- NestJS 12 decorators and metadata reflection work with ESM
- Prisma 7 supports ESM with proper configuration

**Project Constraints:**
- Need fast test feedback loop (unit tests should run in < 5s)
- Build times should be minimal (< 30s for incremental builds)
- CI pipeline should complete quickly
- Developer experience matters (watch mode, hot reload)

**Risks:**
- ESM adoption is relatively new in NestJS
- Some npm packages may not have ESM exports
- Decorator metadata in ESM requires specific TypeScript configuration
- Migration from ESM to CJS would be costly if needed

## Decision

We will use **ESM + Vitest + Rspack** as the foundation for the NestJS monorepo.

**Implementation:**
1. Set `"type": "module"` in root `package.json`
2. Use Vitest for unit and integration tests
3. Use NestJS Rspack builder (`@nestjs/mau`)
4. All imports must include `.js` extensions (TypeScript convention for ESM)
5. Configure TypeScript with `moduleResolution: "Bundler"` and `esModuleInterop: true`

**Rollback Rule:**
If any of the following blockers occur during M0 or M1:
- Decorator metadata fails consistently
- Prisma 7 adapter has breaking issues with ESM
- Critical npm dependencies cannot be loaded
- Build or test performance degrades significantly

Then we fall back to:
- CommonJS (`"type": "commonjs"`)
- Jest for testing
- Keep Rspack builder (or switch to Webpack if required)

## Consequences

### Positive

1. **Performance**: Vitest runs 2-5x faster than Jest for our use case
2. **Modern Stack**: Aligns with Node.js and JavaScript ecosystem direction
3. **Build Speed**: Rspack is significantly faster than Webpack (up to 10x)
4. **Developer Experience**: Hot module replacement works better with ESM
5. **Future-Proof**: ESM is the standard; CJS is legacy
6. **Smaller Bundles**: ESM tree-shaking is more effective
7. **Native Support**: Node 24 LTS has excellent native ESM support

### Negative

1. **Learning Curve**: Team needs to understand `.js` extension convention
2. **Import Syntax**: Relative imports require explicit `.js` extensions
3. **Debugging**: Some tooling may have worse ESM debugging support
4. **Package Compatibility**: Occasional issues with CJS-only packages (workaround: dynamic imports)
5. **Migration Risk**: If we need to roll back, it requires significant rework

### Neutral

1. **CI Configuration**: No significant difference in CI setup
2. **Documentation**: Need to document ESM conventions in project README
3. **Monitoring**: Need to track build and test performance to ensure gains are real

### Monitoring Points

Track these metrics during M0-M2 to validate the decision:

- Unit test execution time (target: < 5s for full suite)
- Integration test execution time (target: < 30s)
- Incremental build time (target: < 10s)
- Full build time (target: < 60s)
- CI pipeline duration (target: < 5 minutes)
- Developer feedback: issues with hot reload, watch mode

If metrics significantly miss targets or developers report consistent frustration, reconsider the rollback rule.

---

**Date**: 2026-10-15  
**Participants**: Lead Developer, Architecture Team  
**References**:
- NestJS 12 ESM documentation
- Vitest official docs
- Node.js ESM specification
- `docs/design/16-libs.md` (tooling conventions)
