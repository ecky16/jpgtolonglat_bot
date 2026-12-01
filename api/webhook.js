module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(200).send('Bot OCR Koordinat Aktif');
  }

  const BOT_TOKEN = process.env.BOT_TOKEN;
  const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

  try {
   const message = req.body?.message;
    const isPhoto = Boolean(message?.photo);
    const isImageDoc = Boolean(message?.document?.mime_type?.startsWith('image/'));

    if (!message || (!isPhoto && !isImageDoc)) {
      return res.status(200).send('OK');
    }

    const chatId = message.chat.id;
    const fileId = isPhoto
      ? message.photo[message.photo.length - 1].file_id
      : message.document.file_id;

    // 1. Ambil file_path dari Telegram
    // 1. Ambil file_path dari Telegram
    const fileRes = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/getFile?file_id=${fileId}`);
    const fileData = await fileRes.json();

    if (!fileData.ok || !fileData.result?.file_path) {
      console.error('Gagal getFile Telegram:', JSON.stringify(fileData), 'Token terbaca:', Boolean(BOT_TOKEN));
      return res.status(200).send('OK');
    }

    const filePath = fileData.result.file_path;

    // 2. Download foto & ubah ke Base64
    const imgRes = await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${filePath}`);
    const imgBuffer = await imgRes.arrayBuffer();
    const base64Image = Buffer.from(imgBuffer).toString('base64');

    // 3. Baca koordinat lewat Gemini 2.5 Flash
    const geminiRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${GEMINI_API_KEY}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                {
                  text: 'Ekstrak koordinat GPS dari watermark foto ini ke format desimal (latitude, longitude). Jika S/LS tambahkan tanda minus (-), jika N/LU positif. Balas HANYA angkanya saja tanpa teks atau penjelasan lain, contoh: -7.875787, 113.057630'
                },
                {
                  inline_data: {
                    mime_type: 'image/jpeg',
                    data: base64Image
                  }
                }
              ]
            }
          ],
          generationConfig: {
            temperature: 0
          }
        })
      }
    );

    const geminiData = await geminiRes.json();
    const coords = geminiData.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || 'Koordinat tidak terbaca';

    // 4. Balas ke Telegram dengan format <code> agar sekali tap langsung copy
    await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: `<code>${coords}</code>`,
        parse_mode: 'HTML',
        reply_to_message_id: message.message_id
      })
    });

    return res.status(200).send('OK');
  } catch (err) {
    console.error(err);
    return res.status(200).send('Error handled');
  }
};
