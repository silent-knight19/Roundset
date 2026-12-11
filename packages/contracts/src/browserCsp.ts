import { z } from 'zod';

// Evaluated before the shared contract barrel's schema modules. In browser
// and browser worker realms, use Zod's supported interpreter, not its
// dynamic-code capability probe or JIT-generated object parsers.
// Node server configuration is intentionally unchanged.
if (typeof location !== 'undefined' && typeof navigator !== 'undefined') {
  z.config({ jitless: true });
}
