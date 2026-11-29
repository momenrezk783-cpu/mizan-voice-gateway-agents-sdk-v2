// src/webhook-test.ts
// Simple test endpoint to debug webhook issues

export async function onRequestGet(context: { env: any; request: Request }) {
  console.log('📡 Webhook test called!');
  return new Response('Webhook test working!', { status: 200 });
}

export async function onRequestPost(context: { env: any; request: Request }) {
  const body = await context.request.json();
  console.log('📩 Incoming Telegram message:', JSON.stringify(body, null, 2));

  // Echo back
  return Response.json({
    ok: true,
    answered: true,
    result: { message: 'Webhook received!' }
  });
}
