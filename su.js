// Kiểm tra dependencies
try {
  var axios = require('axios');
  var ytdl = require('@distube/ytdl-core');
  var fs = require('fs');
  var path = require('path');
  var moment = require('moment-timezone');
  var Youtube = require('youtube-search-api');
  var { createReadStream, unlinkSync, statSync } = require('fs-extra');
} catch (error) {
  console.error('Thiếu dependencies:', error.message);
  throw new Error('Su cần cài các package nè! Chạy "npm install axios @distube/ytdl-core moment-timezone youtube-search-api fs-extra" nha!');
}

// API configuration
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || 'AIzaSyBiXo4LzSI94-hWewIUSurUbGK8BM4Yor0';
const GEMINI_API_URL = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent';

// Rate limiting và caching
const rateLimit = new Map(); // Lưu thời gian xử lý cuối cùng cho mỗi threadID
const musicLimit = new Map(); // Giới hạn tải nhạc
const intentCache = new Map(); // Bộ nhớ đệm cho kết quả analyzeIntent
const CACHE_TTL = 5 * 60 * 1000; // 5 phút
const RATE_LIMIT_MS = 2000; // 2 giây giữa các tin nhắn
const MUSIC_LIMIT_MS = 30 * 1000; // 30 giây giữa các tải nhạc
const MAX_FILE_SIZE = 25 * 1024 * 1024; // 25 MB

// Hàm lấy icon theo loại match
function getMatchIcon(matchType) {
  const icons = {
    exact: '🎯',
    contains: '🔍',
    no_space: '📝',
    words: '🔤',
    word_similar: '🌟',
    similar: '🔗'
  };
  return icons[matchType] || '❓';
}

// Hàm tính khoảng cách Levenshtein
function levenshteinDistance(str1, str2) {
  const matrix = [];
  for (let i = 0; i <= str2.length; i++) {
    matrix[i] = [i];
  }
  for (let j = 0; j <= str1.length; j++) {
    matrix[0][j] = j;
  }
  for (let i = 1; i <= str2.length; i++) {
    for (let j = 1; j <= str1.length; j++) {
      if (str2.charAt(i - 1) === str1.charAt(j - 1)) {
        matrix[i][j] = matrix[i - 1][j - 1];
      } else {
        matrix[i][j] = Math.min(
          matrix[i - 1][j - 1] + 1,
          matrix[i][j - 1] + 1,
          matrix[i - 1][j] + 1
        );
      }
    }
  }
  return matrix[str2.length][str1.length];
}

// Hàm tính điểm tương đồng
function calculateSimilarity(str1, str2) {
  const maxLength = Math.max(str1.length, str2.length);
  if (maxLength === 0) return 100;
  const distance = levenshteinDistance(str1.toLowerCase(), str2.toLowerCase());
  return Math.round(((maxLength - distance) / maxLength) * 100);
}

// Hàm tìm kiếm thành viên với thuật toán tương đồng
function findSimilarMembers(members, keyword) {
  if (!members || !Array.isArray(members)) return [];
  const keywordLower = keyword.toLowerCase().trim();
  const results = [];
  
  members.forEach(user => {
    if (!user.name || !user.id) return;
    const userName = user.name.toLowerCase().trim();
    let maxScore = 0;
    let matchType = 'none';
    
    if (userName === keywordLower) {
      maxScore = 100;
      matchType = 'exact';
    } else if (userName.includes(keywordLower)) {
      maxScore = 95;
      matchType = 'contains';
    } else if (userName.replace(/\s+/g, '').includes(keywordLower.replace(/\s+/g, ''))) {
      maxScore = 90;
      matchType = 'no_space';
    } else if (keywordLower.split(' ').every(word => userName.includes(word))) {
      maxScore = 85;
      matchType = 'words';
    } else {
      const similarity = calculateSimilarity(userName, keywordLower);
      if (similarity >= 60) {
        maxScore = similarity;
        matchType = 'similar';
      }
      
      const userWords = userName.split(' ');
      const keywordWords = keywordLower.split(' ');
      
      for (const userWord of userWords) {
        for (const keywordWord of keywordWords) {
          const wordSimilarity = calculateSimilarity(userWord, keywordWord);
          if (wordSimilarity > maxScore && wordSimilarity >= 70) {
            maxScore = wordSimilarity;
            matchType = 'word_similar';
          }
        }
      }
    }
    
    if (maxScore > 0) {
      results.push({
        ...user,
        score: maxScore,
        matchType: matchType
      });
    }
  });
  
  return results.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const typeOrder = { exact: 5, contains: 4, no_space: 3, words: 2, word_similar: 1, similar: 0 };
    return (typeOrder[b.matchType] || 0) - (typeOrder[a.matchType] || 0);
  });
}

// Hàm gọi Gemini AI với retry và timeout
async function callGeminiAI(prompt) {
  if (!GEMINI_API_KEY || GEMINI_API_KEY === 'your-gemini-api-key-here') {
    console.error('Lỗi: Thiếu GEMINI_API_KEY');
    return '😿 Su xin lỗi nha, hông có API key để liên lạc với AI á! Kêu admin set key nha anh!';
  }

  const maxRetries = 4;
  let attempt = 0;
  let delay = 1000; // Bắt đầu với 1 giây

  while (attempt < maxRetries) {
    try {
      const response = await axios.post(
        `${GEMINI_API_URL}?key=${GEMINI_API_KEY}`,
        { contents: [{ parts: [{ text: prompt }] }] },
        { 
          timeout: 15000,
          headers: { 'Content-Type': 'application/json' }
        }
      );

      if (!response.data || typeof response.data !== 'object') {
        throw new Error('Phản hồi không phải JSON hợp lệ');
      }

      console.log(`Gọi Gemini API thành công (lần ${attempt + 1})`);
      return response.data.candidates[0].content.parts[0].text;
    } catch (error) {
      attempt++;
      console.error(`Lỗi Gemini API (lần ${attempt}):`, error.message);
      
      if (error.response) {
        const status = error.response.status;
        if (status === 429) {
          console.log('Rate limit Gemini API, chờ 60 giây...');
          await new Promise(resolve => setTimeout(resolve, 60000));
          continue;
        }
        if (status === 403) {
          return '😿 Su xin lỗi, API key hông đúng nè! Kêu admin kiểm tra lại key tại https://console.cloud.google.com nha anh!';
        }
        if ([408, 500, 502, 503, 504].includes(status)) {
          if (attempt === maxRetries) {
            return `😿 Su xin lỗi, thử ${maxRetries} lần mà hông liên lạc được với AI á! Thử lại sau nha anh!`;
          }
          console.log(`Thử lại sau ${delay}ms...`);
          await new Promise(resolve => setTimeout(resolve, delay));
          delay = Math.min(delay * 2, 8000);
          continue;
        }
      } else if (error.code === 'ECONNABORTED') {
        if (attempt === maxRetries) {
          return `😿 Su xin lỗi, API timeout ${maxRetries} lần rồi á! Kiểm tra mạng hoặc thử lại sau nha anh!`;
        }
        console.log(`Timeout, thử lại sau ${delay}ms...`);
        await new Promise(resolve => setTimeout(resolve, delay));
        delay = Math.min(delay * 2, 8000);
        continue;
      }
      return `😿 Su xin lỗi, có lỗi khi liên lạc với AI nè: ${error.message}! Thử lại sau nha anh!`;
    }
  }
}

// Hàm tải nhạc từ YouTube
async function downloadMusicFromYoutube(link, path, threadID, api) {
  if (!link) return api.sendMessage('😿 Su xin lỗi, thiếu link YouTube nè anh ơi! 😺', threadID);
  const timestart = Date.now();
  
  try {
    const stream = ytdl(link, {
      filter: format => format.quality === 'tiny' && format.audioBitrate === 128 && format.hasAudio === true
    });
    const writeStream = fs.createWriteStream(path);
    
    stream.pipe(writeStream);
    
    return new Promise((resolve, reject) => {
      writeStream.on('close', async () => {
        try {
          if (statSync(path).size > MAX_FILE_SIZE) {
            unlinkSync(path);
            return api.sendMessage('😿 File nhạc quá lớn (hơn 25MB) nè anh ơi! Thử bài khác nha! 😺', threadID);
          }
          
          const data = await ytdl.getInfo(link);
          const result = {
            title: data.videoDetails.title,
            dur: Number(data.videoDetails.lengthSeconds),
            viewCount: data.videoDetails.viewCount,
            likes: data.videoDetails.likes,
            uploadDate: data.videoDetails.uploadDate,
            sub: data.videoDetails.author.subscriber_count,
            author: data.videoDetails.author.name,
            timestart: timestart
          };
          resolve(result);
        } catch (error) {
          reject(error);
        }
      });
      stream.on('error', (error) => reject(error));
    });
  } catch (error) {
    console.error('Lỗi tải MP3:', error.message);
    return api.sendMessage(`😿 Su xin lỗi, hông tải được nhạc á: ${error.message}! Thử lại sau nha anh!`, threadID);
  }
}

// Hàm tìm kiếm bài hát trên YouTube
async function searchYouTubeSong(query, threadID, api, messageID, senderID) {
  try {
    const data = (await Youtube.GetListByKeyword(query, false, 5)).items;
    if (!data || data.length === 0) {
      return api.sendMessage(`😿 Su tìm hông thấy bài hát "${query}" trên YouTube á! Thử tên khác nha anh!`, threadID);
    }

    const link = [];
    let msg = "", num = 0;
    for (let value of data) {
      link.push(value.id);
      num++;
      msg += `${num}. - ${value.title}\n⏰ Time: ${value.length.simpleText}\n🌐 Tên Kênh: ${value.channelTitle}\n\n`;
    }
    
    const body = `📝 Su tìm thấy ${link.length} bài hát khớp với "${query}" nè anh!\n\n${msg}\nReply số (1-${link.length}) để chọn bài nha! 😽`;
    return api.sendMessage({ body }, threadID, (error, info) => {
      global.client.handleReply.push({
        type: 'music',
        name: module.exports.config.name,
        messageID: info.messageID,
        author: senderID,
        link
      });
    }, messageID);
  } catch (error) {
    console.error('Lỗi tìm kiếm YouTube:', error.message);
    return api.sendMessage(`😿 Su xin lỗi, hông tìm được nhạc á: ${error.message}! Thử lại sau nha anh!`, threadID);
  }
}

// Hàm chuyển đổi thời gian
function convertHMS(value) {
  const sec = parseInt(value, 10);
  let hours = Math.floor(sec / 3600);
  let minutes = Math.floor((sec - (hours * 3600)) / 60);
  let seconds = sec - (hours * 3600) - (minutes * 60);
  if (hours < 10) hours = "0" + hours;
  if (minutes < 10) minutes = "0" + minutes;
  if (seconds < 10) seconds = "0" + seconds;
  return (hours !== '00' ? hours + ':' : '') + minutes + ':' + seconds;
}

// Hàm phân tích ý định bằng AI
async function analyzeIntent(message, threadInfo, api, threadID, senderID) {
  const cacheKey = `${threadID}:${message.toLowerCase()}`;
  const cached = intentCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
    console.log('Dùng cache cho:', cacheKey);
    return cached.intent;
  }

  const messageLower = message.toLowerCase().trim();
  if (messageLower.includes('tag') || messageLower.includes('gọi') || messageLower.includes('tìm')) {
    const args = messageLower.replace(/tag|gọi|tìm/, '').trim();
    return { action: 'tag', args: [args] };
  }
  if (messageLower.includes('kick') || messageLower.includes('đuổi')) {
    const args = messageLower.replace(/kick|đuổi/, '').trim();
    return { action: 'kick', args: [args] };
  }
  if (messageLower.includes('nhạc') || messageLower.includes('tải nhạc')) {
    const args = messageLower.replace(/nhạc|tải nhạc/, '').trim();
    return { action: 'music', args: [args] };
  }

  const prompt = `
    Phân tích tin nhắn sau và xác định ý định của người dùng: "${message}".
    Các lệnh có thể thực hiện: tag, kick, music, chat.
    - Nếu tin nhắn yêu cầu tag (ví dụ: "tag Duy", "gọi Duy", "tìm Duy"), trả về { action: "tag", args: ["Duy"] }.
    - Nếu yêu cầu kick (ví dụ: "kick Duy", "đuổi Duy"), trả về { action: "kick", args: ["Duy"] }.
    - Nếu yêu cầu tải nhạc hoặc tìm bài hát (ví dụ: "nhạc Shape of You", "tải nhạc https://youtu.be/xxx"), trả về { action: "music", args: ["Shape of You"] } hoặc { action: "music", args: ["https://youtu.be/xxx"] }.
    - Nếu không có từ khóa tag, kick, nhạc, hoặc chỉ có "su" (ví dụ: "su ơi", "su khỏe không"), trả về { action: "chat", args: [nội_dung] }.
    Trả về định dạng JSON: { action: string, args: array }
  `;
  
  try {
    const response = await callGeminiAI(prompt);
    if (!response || typeof response !== 'string' || response.includes('�')) {
      throw new Error('Phản hồi từ Gemini không hợp lệ');
    }
    const intent = JSON.parse(response);
    intentCache.set(cacheKey, { intent, timestamp: Date.now() });
    return intent;
  } catch (error) {
    console.error('Lỗi phân tích ý định:', error.message);
    return { action: 'chat', args: [message] };
  }
}

// Cấu hình module
module.exports.config = {
  name: "su",
  version: "1.6.2",
  hasPermssion: 0,
  credits: "Your Name",
  description: "Chat với Su siêu cute! Chỉ cần có từ 'su' là Su trả lời nè, dùng tag/kick/nhạc để quản lý nhóm hoặc tải nhạc!",
  commandCategory: "group",
  usages: "su [tag|kick|nhạc] <args> hoặc bất kỳ câu có từ 'su'",
  cooldowns: 3
};

// Xử lý phản hồi chọn bài hát
module.exports.handleReply = async function ({ api, event, handleReply }) {
  const timeNow = moment().tz('Asia/Ho_Chi_Minh').format('HH:mm:ss');
  if (handleReply.type !== 'music' || handleReply.author !== event.senderID) return;
  
  const choice = parseInt(event.body);
  if (isNaN(choice) || choice < 1 || choice > handleReply.link.length) {
    return api.sendMessage(`😿 Su xin lỗi, anh chọn số từ 1 đến ${handleReply.link.length} thôi nha! 😺`, event.threadID, event.messageID);
  }

  const path = `${__dirname}/cache/su-${event.senderID}.mp3`;
  try {
    const data = await downloadMusicFromYoutube(`https://www.youtube.com/watch?v=${handleReply.link[choice - 1]}`, path, event.threadID, api);
    if (typeof data === 'string') return; // Lỗi đã được xử lý
    
    const convertedTime = moment(data.uploadDate).tz('Asia/Ho_Chi_Minh').format('DD/MM/YYYY');
    api.unsendMessage(handleReply.messageID);
    return api.sendMessage({
      body: `🎬 Title: ${data.title} (${convertHMS(data.dur)})\n` +
            `📆 Ngày tải lên: ${convertedTime}\n` +
            `🔍 Tên kênh: ${data.author} (${data.sub || 'N/A'})\n` +
            `🌐 Lượt xem: ${data.viewCount}\n` +
            `⏳ Thời gian xử lý: ${Math.floor((Date.now() - data.timestart) / 1000)} giây\n` +
            `⏰ Time: ${timeNow}`,
      attachment: createReadStream(path)
    }, event.threadID, () => unlinkSync(path), event.messageID);
  } catch (error) {
    console.error('Lỗi handleReply:', error.message);
    return api.sendMessage(`😿 Su xin lỗi, hông tải được nhạc á: ${error.message}! Thử lại sau nha anh!`, event.threadID, event.messageID);
  }
};

// Xử lý mọi tin nhắn chứa "su"
module.exports.handleEvent = async function ({ api, event }) {
  const { threadID, messageID, senderID, body } = event;
  
  // Bỏ qua tin nhắn từ chính bot
  if (senderID === api.getCurrentUserID()) return;
  
  if (!body || !/su/i.test(body)) return; // Chỉ xử lý tin nhắn có "su"

  // Kiểm tra rate limit
  const now = Date.now();
  const lastProcessed = rateLimit.get(threadID) || 0;
  if (now - lastProcessed < RATE_LIMIT_MS) {
    console.log(`Rate limit cho thread ${threadID}, bỏ qua tin nhắn:`, body);
    return;
  }
  rateLimit.set(threadID, now);

  // Phản hồi nhanh cho tin nhắn chỉ có "su"
  const bodyLower = body.toLowerCase().trim();
  if (bodyLower === "su") {
    return api.sendMessage(
      `😺 **Su nghe anh gọi nè!** 😽\n` +
      `Nhưng Su hông hiểu anh muốn gì á! 😿\n` +
      `💡 **Thử nói rõ hơn nha:** su tag Duy, su nhạc Shape of You, hoặc su ơi khỏe hông?`,
      threadID, messageID
    );
  }

  try {
    const threadInfo = await api.getThreadInfo(threadID);
    if (!threadInfo) throw new Error('Không lấy được thông tin nhóm');
    const members = threadInfo.userInfo || [];
    const adminIDs = threadInfo.adminIDs?.map(a => a.id) || [];

    // Kiểm tra từ khóa đặc biệt
    const specialKeywords = ['tag', 'kick', 'nhạc'];
    const isSpecial = specialKeywords.some(keyword => bodyLower.includes(keyword));
    let action, args;
    
    if (isSpecial) {
      ({ action, args } = await analyzeIntent(body, threadInfo, api, threadID, senderID));
    } else {
      action = "chat";
      args = [body];
    }
    
    const keyword = args.join(" ").toLowerCase().trim();

    // Xử lý theo ý định
    switch (action) {
      case "tag":
        if (!keyword) {
          return api.sendMessage(`😾 **Su cần tên để tag nè anh ơi!** 😺 Ví dụ: su tag Duy`, threadID, messageID);
        }
        await handleTagAction(api, threadID, messageID, findSimilarMembers(members, keyword), keyword);
        break;
      case "kick":
        if (!keyword) {
          return api.sendMessage(`😾 **Su cần tên để kick nè anh ơi!** 😺 Ví dụ: su kick Duy`, threadID, messageID);
        }
        await handleKickAction(api, threadID, messageID, senderID, findSimilarMembers(members, keyword), adminIDs, keyword);
        break;
      case "music":
        if (!keyword) {
          return api.sendMessage(`😾 **Anh ơi, đưa Su tên bài hát hoặc link YouTube nè!** 😺 Ví dụ: su nhạc Shape of You`, threadID, messageID);
        }
        const lastMusic = musicLimit.get(threadID) || 0;
        if (now - lastMusic < MUSIC_LIMIT_MS) {
          return api.sendMessage(
            `😿 Su xin lỗi, anh tải nhạc nhanh quá, Su đuối á! 😺\n` +
            `Chờ ${Math.ceil((MUSIC_LIMIT_MS - (now - lastMusic)) / 1000)} giây nữa nha anh! 💨`,
            threadID, messageID
          );
        }
        const path = `${__dirname}/cache/su-${senderID}.mp3`;
        if (fs.existsSync(path)) unlinkSync(path);
        
        if (keyword.includes('youtube.com') || keyword.includes('youtu.be')) {
          const data = await downloadMusicFromYoutube(keyword, path, threadID, api);
          if (typeof data === 'string') return;
          
          const timeNow = moment().tz('Asia/Ho_Chi_Minh').format('HH:mm:ss');
          const convertedTime = moment(data.uploadDate).tz('Asia/Ho_Chi_Minh').format('DD/MM/YYYY');
          musicLimit.set(threadID, now);
          return api.sendMessage({
            body: `🎬 Title: ${data.title} (${convertHMS(data.dur)})\n` +
                  `📆 Ngày tải lên: ${convertedTime}\n` +
                  `🔍 Tên kênh: ${data.author} (${data.sub || 'N/A'})\n` +
                  `🌐 Lượt xem: ${data.viewCount}\n` +
                  `⏳ Thời gian xử lý: ${Math.floor((Date.now() - data.timestart) / 1000)} giây\n` +
                  `⏰ Time: ${timeNow}`,
            attachment: createReadStream(path)
          }, threadID, () => unlinkSync(path), messageID);
        } else {
          await searchYouTubeSong(keyword, threadID, api, messageID, senderID);
        }
        break;
      case "chat":
        const aiResponse = await callGeminiAI(keyword || body);
        return api.sendMessage(`🤖 **Su trả lời nè:**\n${aiResponse}`, threadID, messageID);
      default:
        return api.sendMessage(
          `😺 **Su nghe anh gọi nè!** 😽\n` +
          `Nhưng Su hông hiểu anh muốn gì á! 😿\n` +
          `💡 **Thử nói rõ hơn nha:** su tag Duy, su nhạc Shape of You, hoặc su ơi khỏe hông?`,
          threadID, messageID
        );
    }
  } catch (error) {
    console.error('Lỗi trong handleEvent:', error.message);
    return api.sendMessage(
      `😿 **Su xin lỗi, có lỗi xảy ra rồi nè!** 😺\n` +
      `🐛 **Chi tiết:** ${error.message}\n` +
      `🔧 **Anh thử lại sau hoặc kêu admin bot sửa nha!**`,
      threadID, messageID
    );
  }
};

// Hàm chính cho lệnh chuẩn
module.exports.run = async function ({ api, event, args }) {
  const { threadID, messageID, senderID } = event;
  
  // Bỏ qua nếu là bot gọi lệnh
  if (senderID === api.getCurrentUserID()) return;
  
  // Kiểm tra rate limit
  const now = Date.now();
  const lastProcessed = rateLimit.get(threadID) || 0;
  if (now - lastProcessed < RATE_LIMIT_MS) {
    console.log(`Rate limit cho thread ${threadID}, bỏ qua lệnh:`, args.join(" "));
    return api.sendMessage(
      `😿 **Su xin lỗi, anh gọi nhanh quá, Su đuối á!** 😺\n` +
      `Chờ xíu rồi thử lại nha anh! 💨`,
      threadID, messageID
    );
  }
  rateLimit.set(threadID, now);

  try {
    const threadInfo = await api.getThreadInfo(threadID);
    if (!threadInfo) throw new Error('Không lấy được thông tin nhóm');
    const members = threadInfo.userInfo || [];
    const adminIDs = threadInfo.adminIDs?.map(a => a.id) || [];
    
    const [action, ...params] = args;
    const keyword = params.join(" ").toLowerCase().trim();
    
    if (!action) {
      return api.sendMessage(
        `😺 **Hướng dẫn dùng lệnh SU nè anh ơi!** 🐾\n\n` +
        `🏷️ **Tag người:** su tag <tên>\n` +
        `👢 **Kick người:** su kick <tên>\n` +
        `🎵 **Tìm/tải nhạc:** su nhạc <tên_bài_hát> hoặc su nhạc <youtube_url>\n` +
        `💬 **Chat với Su:** su <câu_bất_kỳ>\n\n` +
        `💡 **Ví dụ nha:** su tag Duy, su nhạc Shape of You, su ơi khỏe hông?\n` +
        `😽 **Cứ nói có từ "su", Su sẽ trả lời ngay!**`,
        threadID, messageID
      );
    }
    
    const actionLower = action.toLowerCase();
    if (!["tag", "kick", "nhạc"].includes(actionLower)) {
      const aiResponse = await callGeminiAI(args.join(" "));
      return api.sendMessage(
        `🤖 **Su trả lời nè:**\n${aiResponse}\n\n` +
        `😽 **Muốn quản lý nhóm? Thử:** su tag Duy, su kick Duy, su nhạc Shape of You`,
        threadID, messageID
      );
    }

    if (!keyword) {
      return api.sendMessage(
        `😿 **Su cần thêm thông tin nè anh ơi!** 😺\n\n` +
        `📝 **Cách dùng:** su ${actionLower} <tên hoặc link>\n` +
        `💡 **Ví dụ:** su ${actionLower} ${actionLower === "nhạc" ? "Shape of You" : "Duy"}`,
        threadID, messageID
      );
    }

    if (actionLower === "nhạc") {
      const lastMusic = musicLimit.get(threadID) || 0;
      if (now - lastMusic < MUSIC_LIMIT_MS) {
        return api.sendMessage(
          `😿 Su xin lỗi, anh tải nhạc nhanh quá, Su đuối á! 😺\n` +
          `Chờ ${Math.ceil((MUSIC_LIMIT_MS - (now - lastMusic)) / 1000)} giây nữa nha anh! 💨`,
          threadID, messageID
        );
      }
      
      const path = `${__dirname}/cache/su-${senderID}.mp3`;
      if (fs.existsSync(path)) unlinkSync(path);
      
      if (keyword.includes('youtube.com') || keyword.includes('youtu.be')) {
        const data = await downloadMusicFromYoutube(keyword, path, threadID, api);
        if (typeof data === 'string') return;
        
        const timeNow = moment().tz('Asia/Ho_Chi_Minh').format('HH:mm:ss');
        const convertedTime = moment(data.uploadDate).tz('Asia/Ho_Chi_Minh').format('DD/MM/YYYY');
        musicLimit.set(threadID, now);
        return api.sendMessage({
          body: `🎬 Title: ${data.title} (${convertHMS(data.dur)})\n` +
                `📆 Ngày tải lên: ${convertedTime}\n` +
                `🔍 Tên kênh: ${data.author} (${data.sub || 'N/A'})\n` +
                `🌐 Lượt xem: ${data.viewCount}\n` +
                `⏳ Thời gian xử lý: ${Math.floor((Date.now() - data.timestart) / 1000)} giây\n` +
                `⏰ Time: ${timeNow}`,
          attachment: createReadStream(path)
        }, threadID, () => unlinkSync(path), messageID);
      } else {
        await searchYouTubeSong(keyword, threadID, api, messageID, senderID);
      }
      return;
    }

    const foundMembers = findSimilarMembers(members, keyword);
    if (foundMembers.length === 0) {
      return api.sendMessage(
        `😿 **Su tìm hoài mà hông thấy "${keyword}" đâu á!** 😺\n\n` +
        `🔍 **Từ khóa:** "${keyword}"\n` +
        `👥 **Tổng người trong nhóm:** ${members.length}\n\n` +
        `💡 **Su gợi ý nè:**\n` +
        `• Thử tên khác như "Nguyễn ${keyword}"\n` +
        `• Kiểm tra chính tả nha\n` +
        `• Dùng "su tag all" để tag hết nè!`,
        threadID, messageID
      );
    }

    switch (actionLower) {
      case "tag":
        await handleTagAction(api, threadID, messageID, foundMembers, keyword);
        break;
      case "kick":
        await handleKickAction(api, threadID, messageID, senderID, foundMembers, adminIDs, keyword);
        break;
    }
    
  } catch (error) {
    console.error("Lỗi trong lệnh su:", error.message);
    return api.sendMessage(
      `😿 **Su xin lỗi, có lỗi xảy ra rồi nè!** 😺\n\n` +
      `🐛 **Chi tiết:** ${error.message}\n` +
      `🔧 **Anh thử lại sau hoặc kêu admin bot sửa nha!**`,
      threadID, messageID
    );
  }
};

// Hàm xử lý tag thành viên
async function handleTagAction(api, threadID, messageID, foundMembers, keyword) {
  if (foundMembers.length > 20) {
    const topResults = foundMembers.slice(0, 10);
    let previewMessage = `😲 **Oái, tìm được nhiều người quá nè anh!** 🎉\n\n`;
    previewMessage += `🔍 **Tìm thấy:** ${foundMembers.length} người\n`;
    previewMessage += `📝 **Từ khóa:** "${keyword}"\n\n`;
    previewMessage += `🏆 **Top 10 người giống nhất nè:**\n`;
    
    topResults.forEach((member, index) => {
      const matchIcon = getMatchIcon(member.matchType);
      previewMessage += `${index + 1}. ${member.name} ${matchIcon} (${member.score}%)\n`;
    });
    
    previewMessage += `\n💡 **Anh thử tên cụ thể hơn nha, như "Nguyễn ${keyword}", để Su tag được hết á!** 😽`;
    return api.sendMessage(previewMessage, threadID, messageID);
  }

  const mentions = foundMembers
    .filter(mem => mem.id && mem.name)
    .map(mem => ({
      tag: mem.name,
      id: mem.id
    }));
  
  let tagMessage = `🔔 **SU TAG NGƯỜI NÈ ANH ƠI!** 🎉\n\n`;
  tagMessage += `👥 **Số lượng:** ${foundMembers.length} người\n`;
  tagMessage += `🔍 **Từ khóa:** "${keyword}"\n\n`;
  
  if (foundMembers.length <= 5) {
    tagMessage += `🏆 **Danh sách chi tiết nè:**\n`;
    foundMembers.forEach((member, index) => {
      const matchIcon = getMatchIcon(member.matchType);
      tagMessage += `${index + 1}. ${member.name} ${matchIcon} (${member.score}%)\n`;
    });
  } else {
    const names = foundMembers.map(mem => mem.name).join(", ");
    tagMessage += `📝 **Danh sách:** ${names}\n`;
  }
  tagMessage += `\n😺 **Su đã tag hết sức luôn nè!** Muốn tìm ai nữa hông, cứ kêu Su nha anh! 💨`;

  try {
    return await api.sendMessage({ body: tagMessage, mentions }, threadID, messageID);
  } catch (error) {
    console.error('Lỗi khi gửi mentions:', error.message);
    return api.sendMessage(
      `${tagMessage}\n\n😿 **Su xin lỗi, hông tag được nè!** 😺 Nhưng đây là danh sách Su tìm được nha!`,
      threadID, messageID
    );
  }
}

// Hàm xử lý kick thành viên
async function handleKickAction(api, threadID, messageID, senderID, foundMembers, adminIDs, keyword) {
  if (!adminIDs.includes(senderID)) {
    return api.sendMessage(
      `😿 **Su xin lỗi, chỉ admin mới kick được nha!** 😺\n` +
      `📝 **Anh liên hệ admin nhóm nha!**`,
      threadID, messageID
    );
  }

  if (!adminIDs.includes(api.getCurrentUserID())) {
    return api.sendMessage(
      `😿 **Su hông có quyền admin nè!** 😺\n` +
      `👑 **Anh cấp quyền admin cho Su nha, rồi Su kick liền!**`,
      threadID, messageID
    );
  }

  if (foundMembers.length > 10) {
    const topResults = foundMembers.slice(0, 10);
    let previewMessage = `😲 **Oái, nhiều người quá nè anh!** 🎉\n\n`;
    previewMessage += `🔍 **Tìm thấy:** ${foundMembers.length} người\n`;
    previewMessage += `📝 **Từ khóa:** "${keyword}"\n\n`;
    previewMessage += `🏆 **Top 10 người giống nhất nè:**\n`;
    
    topResults.forEach((member, index) => {
      const matchIcon = getMatchIcon(member.matchType);
      const adminBadge = adminIDs.includes(member.id) ? "👑" : "";
      previewMessage += `${index + 1}. ${member.name} ${matchIcon} (${member.score}%) ${adminBadge}\n`;
    });
    
    previewMessage += `\n💡 **Anh thử tên cụ thể hơn nha, như "Nguyễn ${keyword}", để Su kick được hết á!** 😽`;
    return api.sendMessage(previewMessage, threadID, messageID);
  }

  let kickedCount = 0;
  let kickedNames = [];
  let failedKicks = [];
  let adminProtected = [];

  for (const user of foundMembers) {
    if (!user.id) {
      failedKicks.push(user.name || "Người không rõ");
      continue;
    }
    if (adminIDs.includes(user.id)) {
      adminProtected.push(user.name);
      continue;
    }

    try {
      await api.removeUserFromGroup(user.id, threadID);
      kickedCount++;
      kickedNames.push(user.name);
      await new Promise(resolve => setTimeout(resolve, 500));
    } catch (error) {
      console.error(`Lỗi kick ${user.name}:`, error.message);
      failedKicks.push(user.name);
    }
  }

  let result = `👢 **SU KICK NGƯỜI NÈ ANH ƠI!** 🎉\n\n`;
  result += `🔍 **Từ khóa:** "${keyword}"\n`;
  result += `👥 **Tìm thấy:** ${foundMembers.length} người\n\n`;

  if (kickedCount > 0) {
    result += `✅ **Đã kick:** ${kickedCount} người\n`;
    result += `📝 **Danh sách:** ${kickedNames.join(", ")}\n\n`;
  }

  if (adminProtected.length > 0) {
    result += `🛡️ **Admin (hông kick được):** ${adminProtected.length} người\n`;
    result += `📝 **Danh sách:** ${adminProtected.join(", ")}\n\n`;
  }

  if (failedKicks.length > 0) {
    result += `😿 **Kick hông được:** ${failedKicks.length} người\n`;
    result += `📝 **Danh sách:** ${failedKicks.join(", ")}\n\n`;
  }

  result += `👮 **Thực hiện bởi:** ${event.senderName || "Anh Hùng Ẩn Danh"}`;

  return api.sendMessage(result, threadID, messageID);
}
