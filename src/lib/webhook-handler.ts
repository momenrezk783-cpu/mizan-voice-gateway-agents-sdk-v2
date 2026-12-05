/**
 * 🔧 Telegram Webhook Handler
 * 
 * High-level guide:
 * - Parses request body as JSON
 * - Logs incoming messages from @MizanconsultBot
 * - Returns success response
 */

export async function handleWebhookRequest(request: Request, env: any = {}) {
  const url = new URL(request.url);

  // Check if it's a Telegram POST request
  if (url.pathname === '/webhook' || url.pathname === '/webhook-test') {
    try {
      const body = await request.json() as Record<string, any>;

      const message = body.message?.text || body.edited_message?.text;
      const chatId = body.message?.chat?.id;

      console.log('📩 TELEGRAM MSG:', {
        update_id: body.update_id,
        message: message,
        chat_id: chatId,
        timestamp: new Date().toISOString()
      });

      return Response.json({
        ok: true,
        answered: true,
        message: `📩 Message received: "${message || 'No text'}" - ${new Date().toISOString()}`
      }, { status: 200 });

    } catch (error) {
      console.error('❌ Webhook error:', error);
      return Response.json({
        ok: false,
        error: 'Failed to process webhook',
        error_message: error instanceof Error ? error.message : String(error)
      }, { status: 400 });
    }
  }

  // Return 405 Method Not Allowed for non-webhook routes
  return Response.json({
    ok: false,
    error: 'Method not allowed'
  }, { status: 405 });
}
