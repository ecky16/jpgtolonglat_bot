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

 // 3. Minta Gemini baca teks koordinat (dengan auto-retry & fallback jika server padat)
    const models = ['gemini-3.8-flash', 'gemini-3.8-flash-lite', 'gemini-3.8-flash'];
    let geminiData = null;
    let lastErrMsg = 'Gagal memanggil Gemini API';

    for (let i = 0; i < models.length; i++) {
      const geminiRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${models[i]}:generateContent?key=${GEMINI_API_KEY}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [
              {
                parts: [
                  {
                    text: 'Baca teks koordinat GPS (latitude dan longitude) dari watermark foto ini persis seperti yang tertulis. Jika tidak ada koordinat di foto, isi string kosong.'
                  },
                  {
                    inline_data: {
                      mime_type: message.document?.mime_type || 'image/jpeg',
                      data: base64Image
                    }
                  }
                ]
              }
            ],
            generationConfig: {
              temperature: 0,
              responseMimeType: 'application/json',
              responseSchema: {
                type: 'OBJECT',
                properties: {
                  lat: { type: 'STRING' },
                  lng: { type: 'STRING' }
                },
                required: ['lat', 'lng']
              }
            }
          })
        }
      );

      const data = await geminiRes.json();

      if (geminiRes.ok && data.candidates?.[0]?.content?.parts?.[0]?.text) {
        geminiData = data;
        break;
      }

      lastErrMsg = data.error?.message || lastErrMsg;
      if (i < models.length - 1) {
        await new Promise((r) => setTimeout(r, 1500));
      }
    }

    if (!geminiData) {
      await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: `⚠️ Server AI lagi padat, coba kirim ulang fotonya sebentar lagi.\n(${lastErrMsg})`
        })
      });
      return res.status(200).send('OK');
    }
    // 4. Konversi berbagai format (DD, DDM, DMS, koma/titik) ke desimal via JS
    const rawText = geminiData.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
    const parsed = JSON.parse(rawText);
    const lat = toDecimal(parsed.lat);
    const lng = toDecimal(parsed.lng);

    const replyText = (lat && lng)
      ? `<code>${lat}, ${lng}</code>`
      : 'Koordinat tidak ditemukan pada watermark foto.';

    await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: replyText,
        parse_mode: 'HTML',
        reply_to_message_id: message.message_id
      })
    });

    return res.status(200).send('OK');
} catch (err) {
    console.error(err);
    if (req.body?.message?.chat?.id && BOT_TOKEN) {
      await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: req.body.message.chat.id,
          text: `⚠️ Error Script: ${err.message}`
        })
      });
    }
    return res.status(200).send('Error handled');
  }
};


function toDecimal(raw) {
  if (!raw) return null;
  // Normalisasi koma ke titik dan samakan simbol kutip menit/detik
  const str = String(raw).trim().replace(/,/g, '.').replace(/[′’]/g, "'").replace(/[″”]/g, '"');
  const isNegative = /^-|[SW]/i.test(str);
  const nums = str.match(/\d+(?:\.\d+)?/g);
  if (!nums || nums.length === 0) return null;

  let dec = parseFloat(nums[0]);
  if (nums[1]) dec += parseFloat(nums[1]) / 60;
  if (nums[2]) dec += parseFloat(nums[2]) / 3600;

  return (isNegative ? -dec : dec).toFixed(6);
}
