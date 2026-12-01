/**
 * @telegram-bot mizan-voice-gateway
 * Telekbot endpoint: https://mizanconsult.com/webhook-test
 */

export async function onRequestPost(context: { request: Request, env: any }) {
  const { request, env } = context;
  
  // Parse telegram message
  const body = await request.json();
  const message = body.message?.text || body.edited_message?.text;
  
  // Log in worker
  console.log('📩 Telegram Message Received:', {
    text: message,
    chat_id: body.message?.chat?.id,
    timestamp: new Date().toISOString()
  });

  // Return success
  return Response.json({
    ok: true,
    answered: true,
    message: 'Telegram webhook received ✅',
    update_id: body.update_id
  });
}