// GET /api/postage-code?code=XYZ — is this a live free postage code?
//
// The cart asks before it shows postage as free, so the shopper knows the code
// worked before they reach Stripe. This is only a preview: checkout checks the
// code again itself and never takes the cart's word for it.
import { validPostageCode } from './shipping.js';

export async function handlePostageCode(request, env) {
  const code = new URL(request.url).searchParams.get('code') || '';
  const valid = validPostageCode(code, env);
  return new Response(JSON.stringify({ valid: Boolean(valid), code: valid }), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      // A code can be switched off in the dashboard at any moment.
      'Cache-Control': 'no-store',
    },
  });
}
