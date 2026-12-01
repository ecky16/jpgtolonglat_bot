module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(200).send('Bot OCR Koordinat Aktif');
  }

  const BOT_TOKEN = process.env.BOT_TOKEN;
  const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

 try {
    const message = req.body?.message;
    if (!message) return res.status(200).send('OK');

    // Filter Whitelist ID Telegram (ambil dari ENV ALLOWED_IDS)
    const allowedIds = (process.env.ALLOWED_IDS || '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean);
    const senderId = String(message.from?.id || '');

    if (allowedIds.length > 0 && !allowedIds.includes(senderId)) {
      await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: message.chat.id,
          text: `⛔ Akses dibatasi.\nID Telegram kamu: <code>${senderId}</code>`,
          parse_mode: 'HTML'
        })
      });
      return res.status(200).send('OK');
    }

    const isPhoto = Boolean(message?.photo);
    const isImageDoc = Boolean(message?.document?.mime_type?.startsWith('image/'));

    if (!isPhoto && !isImageDoc) {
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

// 3. Utama: Baca teks watermark via OCR.space Engine 2 (cepat & tanpa antrean AI)
    const OCR_KEY = process.env.OCR_SPACE_KEY || 'helloworld';
    const mimeType = message.document?.mime_type || 'image/jpeg';
    const formBody = new URLSearchParams({
      base64Image: `data:${mimeType};base64,${base64Image}`,
      language: 'eng',
      OCREngine: '2',
      scale: 'true'
    });

    const ocrRes = await fetch('https://api.ocr.space/parse/image', {
      method: 'POST',
      headers: {
        apikey: OCR_KEY,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: formBody.toString()
    });

    const ocrData = await ocrRes.json();
    const ocrText = ocrData?.ParsedResults?.[0]?.ParsedText || '';
    let coords = extractCoordsFromText(ocrText);

    // 4. Cadangan: Jika OCR belum ketemu koordinatnya, baru lempar ke Gemini
    if (!coords && GEMINI_API_KEY) {
      const geminiRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent?key=${GEMINI_API_KEY}`,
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
                      mime_type: mimeType,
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

      const geminiData = await geminiRes.json();
      if (geminiRes.ok && geminiData.candidates?.[0]?.content?.parts?.[0]?.text) {
        const parsed = JSON.parse(geminiData.candidates[0].content.parts[0].text);
        const lat = toDecimal(parsed.lat);
        const lng = toDecimal(parsed.lng);
        if (lat && lng) coords = { lat, lng };
      }
    }

    const replyText = coords
      ? `<code>${coords.lat}, ${coords.lng}</code>`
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
function extractCoordsFromText(text) {
  if (!text) return null;

  // 1. Format DMS (misal: 7°49'10,086"S 113°22'14,136"E)
  const dmsLat = text.match(/(?:([NS])\s*(\d{1,2})\s*[°º*]\s*(\d{1,2})\s*['′’]\s*(\d{1,2}(?:[.,]\d+)?)\s*["″”]?|(\d{1,2})\s*[°º*]\s*(\d{1,2})\s*['′’]\s*(\d{1,2}(?:[.,]\d+)?)\s*["″”]?\s*([NS]))/i);
  const dmsLng = text.match(/(?:([EW])\s*(\d{1,3})\s*[°º*]\s*(\d{1,2})\s*['′’]\s*(\d{1,2}(?:[.,]\d+)?)\s*["″”]?|(\d{1,3})\s*[°º*]\s*(\d{1,2})\s*['′’]\s*(\d{1,2}(?:[.,]\d+)?)\s*["″”]?\s*([EW]))/i);

  if (dmsLat && dmsLng) {
    const latStr = dmsLat[1]
      ? `${dmsLat[2]}°${dmsLat[3]}'${dmsLat[4]}"${dmsLat[1]}`
      : `${dmsLat[5]}°${dmsLat[6]}'${dmsLat[7]}"${dmsLat[8]}`;
    const lngStr = dmsLng[1]
      ? `${dmsLng[2]}°${dmsLng[3]}'${dmsLng[4]}"${dmsLng[1]}`
      : `${dmsLng[5]}°${dmsLng[6]}'${dmsLng[7]}"${dmsLng[8]}`;
    const lat = toDecimal(latStr);
    const lng = toDecimal(lngStr);
    if (lat && lng) return { lat, lng };
  }

  // 2. Format Desimal + Arah (misal: 7.750065°S, 113.214927°E)
  const ddCardLat = text.match(/(?:([NS])\s*(\d{1,2}[.,]\d{3,})\s*[°º*]?|(\d{1,2}[.,]\d{3,})\s*[°º*]?\s*([NS]))/i);
  const ddCardLng = text.match(/(?:([EW])\s*(\d{1,3}[.,]\d{3,})\s*[°º*]?|(\d{1,3}[.,]\d{3,})\s*[°º*]?\s*([EW]))/i);

  if (ddCardLat && ddCardLng) {
    const latStr = ddCardLat[1] ? `${ddCardLat[2]}${ddCardLat[1]}` : `${ddCardLat[3]}${ddCardLat[4]}`;
    const lngStr = ddCardLng[1] ? `${ddCardLng[2]}${ddCardLng[1]}` : `${ddCardLng[3]}${ddCardLng[4]}`;
    const lat = toDecimal(latStr);
    const lng = toDecimal(lngStr);
    if (lat && lng) return { lat, lng };
  }

  // 3. Format Desimal Bertanda Minus (misal: -7.750065, 113.214927)
  const signedDd = text.match(/(-?\d{1,2}[.,]\d{4,})\s*[°º*]?\s*[,;\s]\s*(?:Long(?:itude)?[:\s]*)?(-?\d{1,3}[.,]\d{4,})/i);
  if (signedDd) {
    const latNum = parseFloat(signedDd[1].replace(',', '.'));
    const lngNum = parseFloat(signedDd[2].replace(',', '.'));
    if (!isNaN(latNum) && !isNaN(lngNum) && Math.abs(latNum) <= 90 && Math.abs(lngNum) <= 180) {
      return { lat: latNum.toFixed(6), lng: lngNum.toFixed(6) };
    }
  }

  return null;
}
