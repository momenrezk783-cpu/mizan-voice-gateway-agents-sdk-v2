/**
 * 🔧 Webhook Handler for Telegram Bot messages
 * 
 * Routes: /webhook and /webhook-test
 * Handles incoming Telegram webhook POST requests
 */

export async function onRequestPost(context: { request: Request; env: any }) {
  const { request } = context;

  try {
    // Parse incoming request body
    const body = await request.json<any>();

    console.log('📩 Incoming Telegram webhook:', {
      update_id: body.update_id,
      message: body.message?.text || body.edited_message?.text,
      chat_id: body.message?.chat.id
    });

    // Test webhook response
    return Response.json({
      ok: true,
      answered: true,
      message: 'Telegram webhook received - Webhook works! 🎉'
    });

  } catch (error) {
    console.error('❌ Webhook processing error:', error);
    return Response.json({
      ok: false,
      error: 'Failed to process webhook',
      details: error instanceof Error ? error.message : String(error)
    }, { status: 400 });
  }
}

export async function onRequestGet(context: { request: Request }) {
  console.log('📡 Webhook test endpoint accessed');

  return Response.json({
    status: 'online',
    source: 'mizan-voice-gateway',
    endpoint: 'webhook-test',
    time: new Date().toISOString(),
    message: 'Telegram webhook test successful! ✅'
  });
}
