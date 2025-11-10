// index.js
import 'dotenv/config';
import { Client, GatewayIntentBits, Events } from 'discord.js';
import { google } from 'googleapis';
import cron from 'node-cron';

// ====== 設定 ======
const SPREADSHEET_ID = process.env.SPREADSHEET_ID;
const SHEET_NAME = process.env.SHEET_NAME || 'Reading';
if (!SPREADSHEET_ID) {
  console.error('❌ SPREADSHEET_ID が未設定です。.env を確認してください。');
  process.exit(1);
}

// 通知先（チャンネル通知推奨）
const NOTIFY_CHANNEL_ID = (process.env.NOTIFY_CHANNEL_ID || '').trim();
// DMで送りたい場合（任意）
const USER_IDS = {
  // 'Hioki': '123456789012345678',
  // 'Koh':   '987654321098765432',
};

// ユーザー → 固定列マップ（ニックネームはDiscordサーバーの表示名に合わせる）
const COLUMN_MAP = {
  'Hioki': { pages: 'B', time: 'C' },
  'Koh':   { pages: 'D', time: 'E' },
  // '山田太郎': { pages: 'F', time: 'G' },
};

// ====== Google Sheets 認証 ======
const scopes = ['https://www.googleapis.com/auth/spreadsheets'];
let sheetsClientPromise = null;
async function getSheetsClient() {
  if (sheetsClientPromise) return sheetsClientPromise;
  sheetsClientPromise = (async () => {
    const saEmail = process.env.GOOGLE_SA_EMAIL;
    const saKeyRaw = process.env.GOOGLE_SA_PRIVATE_KEY || '';
    if (saEmail && saKeyRaw) {
      const processedKey = saKeyRaw.replace(/\\n/g, '\n');
      const jwt = new google.auth.JWT({ email: saEmail, key: processedKey, scopes });
      await jwt.authorize();
      return google.sheets({ version: 'v4', auth: jwt });
    }
    if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
      const googleAuth = new google.auth.GoogleAuth({ keyFile: process.env.GOOGLE_APPLICATION_CREDENTIALS, scopes });
      const authClient = await googleAuth.getClient();
      return google.sheets({ version: 'v4', auth: authClient });
    }
    console.error('❌ GOOGLE_SA_EMAIL/GOOGLE_SA_PRIVATE_KEY か GOOGLE_APPLICATION_CREDENTIALS を設定してください。');
    process.exit(1);
  })();
  return sheetsClientPromise;
}

// ====== ユーティリティ ======
function todayJST() {
  const now = new Date();
  const jst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  const yyyy = jst.getUTCFullYear();
  const mm = String(jst.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(jst.getUTCDate()).padStart(2, '0');
  return `${yyyy}/${mm}/${dd}`;
}
const norm = (s) => (s || '').normalize('NFKC').trim();

function colLetterToIndex(letter) {
  let n = 0;
  for (const ch of letter.toUpperCase()) {
    if (ch < 'A' || ch > 'Z') break;
    n = n * 26 + (ch.charCodeAt(0) - 64);
  }
  return n; // 1-based
}
function colIndexToLetter(idx) {
  let s = '';
  while (idx > 0) {
    const m = (idx - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    idx = Math.floor((idx - 1) / 26);
  }
  return s;
}

async function getSheetValues() {
  const sheets = await getSheetsClient();
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID,
    range: `${SHEET_NAME}!A:ZZ`,
  });
  return res.data.values || [];
}
async function setCellValue(rowIdx1, colIdx1, value) {
  const sheets = await getSheetsClient();
  const a1 = `${SHEET_NAME}!${colIndexToLetter(colIdx1)}${rowIdx1}`;
  await sheets.spreadsheets.values.update({
    spreadsheetId: SPREADSHEET_ID,
    range: a1,
    valueInputOption: 'RAW',
    requestBody: { values: [[value]] },
  });
}
async function ensureHeaderRow(values) {
  if (values.length === 0 || (values[0] || [])[0] !== 'Date') {
    await setCellValue(1, 1, 'Date');
  }
}
async function ensureTodayRow(values) {
  const today = todayJST();
  for (let r = 1; r < values.length; r++) {
    if ((values[r][0] || '') === today) return r + 1; // 1-based
  }
  const newRowIndex1 = values.length + 1;
  await setCellValue(newRowIndex1, 1, today);
  return newRowIndex1;
}
function resolveFixedColumn(displayName, kind /* 'pages' | 'time' */) {
  for (const k of Object.keys(COLUMN_MAP)) {
    if (norm(k) === norm(displayName)) {
      const letter = COLUMN_MAP[k][kind];
      if (!letter) throw new Error(`COLUMN_MAPに ${k} の ${kind} 列が設定されていません。`);
      return colLetterToIndex(letter);
    }
  }
  throw new Error(`COLUMN_MAPに「${displayName}」の設定が見つかりません。`);
}
async function ensureHeaderLabel(values, colIdx1, label) {
  const currentHeader = (values[0] || [])[colIdx1 - 1] || '';
  if (!norm(currentHeader)) {
    await setCellValue(1, colIdx1, label);
  }
}

// 今日の行を探すだけ（無ければ0）
function findTodayRowIndex1(values) {
  const today = todayJST();
  for (let r = 1; r < values.length; r++) {
    if ((values[r][0] || '') === today) return r + 1; // 1-based
  }
  return 0;
}
// セル値を安全取得
function getCell(values, rowIdx1, colIdx1) {
  const r0 = rowIdx1 - 1;
  const c0 = colIdx1 - 1;
  return ((values[r0] || [])[c0] ?? '').toString().trim();
}

// ====== Discord Bot ======
const client = new Client({ intents: [GatewayIntentBits.Guilds] });

client.once(Events.ClientReady, async (c) => {
  console.log(`✅ Logged in as ${c.user.tag}`);
  console.log('[boot] NOTIFY_CHANNEL_ID from env =', NOTIFY_CHANNEL_ID);

  // 起動時に一度、チャンネル解決テスト
  if (NOTIFY_CHANNEL_ID) {
    try {
      const testCh = await client.channels.fetch(NOTIFY_CHANNEL_ID);
      console.log('[boot] resolved channel:', {
        id: testCh?.id, name: testCh?.name, guild: testCh?.guild?.name, guildId: testCh?.guild?.id
      });
    } catch (e) {
      console.error('[boot] failed to fetch channel:', NOTIFY_CHANNEL_ID, e?.code, e?.message);
    }
  }

  // ★ テスト用: 毎分（OKなら '0 0 23 * * *' に戻す）
  cron.schedule(
    '0 0 23 * * *',
    () => {
      console.log('[cron] schedule tick');
      notifyBlanksAt2300();
    },
    { timezone: 'Asia/Tokyo' }
  );
});

// ★ 通知ジョブ本体（堅牢化済み）
async function notifyBlanksAt2300() {
  try {
    const envId = NOTIFY_CHANNEL_ID;
    console.log('[cron] env NOTIFY_CHANNEL_ID =', envId);

    // 1) チャンネルをIDで取得（失敗なら終了）
    let ch = null;
    try {
      ch = await client.channels.fetch(envId);
    } catch (e) {
      console.error('[cron] fetch failed:', envId, e?.code, e?.message);
      return;
    }

    // 2) Text送信可能か & ID一致か確認
    if (!ch?.isTextBased() || ch.id !== envId) {
      console.error('[cron] abort: channel mismatch or not text-based', {
        envId, fetchedId: ch?.id, name: ch?.name
      });
      return;
    }
    console.log('[cron] sending to:', { id: ch.id, name: ch.name, guild: ch.guild?.name });

    // 3) シート読み取り
    const values = await getSheetValues();
    if (values.length === 0 || (values[0] || [])[0] !== 'Date') return;

    const rowIdx1 = findTodayRowIndex1(values);
    if (!rowIdx1) return;

    // 4) 両方空の人を抽出
    const blanks = [];
    for (const displayName of Object.keys(COLUMN_MAP)) {
      const map = COLUMN_MAP[displayName];
      const colPages = colLetterToIndex(map.pages);
      const colTime  = colLetterToIndex(map.time);
      const vPages = getCell(values, rowIdx1, colPages);
      const vTime  = getCell(values, rowIdx1, colTime);
      if (!vPages && !vTime) blanks.push(displayName);
    }
    if (blanks.length === 0) return;

    const mentions = blanks.map((name) => (USER_IDS[name] ? `<@${USER_IDS[name]}>` : `**${name}**`));
    await ch.send(
      `⏰ 23:00 のお知らせ（${todayJST()}）\n` +
      `以下の方は *pages* と *time* の両方が未入力です：\n• ${mentions.join('\n• ')}\n` +
      `入力後はこの通知は来ません。/study と /time をどうぞ！`
    );
  } catch (e) {
    console.error('23時通知ジョブでエラー:', e);
  }
}

client.on(Events.InteractionCreate, async (interaction) => {
  try {
    if (!interaction.isChatInputCommand()) return;

    // サーバー内表示名（ニックネーム最優先）
    const memberName =
      interaction.member?.displayName ||
      interaction.member?.nickname ||
      interaction.user.globalName ||
      interaction.user.username;

    switch (interaction.commandName) {
      case 'study': {
        await interaction.deferReply({ flags: 64 });

        const pages = interaction.options.getInteger('pages', true);
        if (pages < 0) {
          await interaction.editReply('ページ数は0以上で入力してね！');
          return;
        }

        let values = await getSheetValues();
        await ensureHeaderRow(values);
        values = await getSheetValues();

        const rowIdx1 = await ensureTodayRow(values);
        values = await getSheetValues();

        const colIdx = resolveFixedColumn(memberName, 'pages');
        await ensureHeaderLabel(values, colIdx, `${memberName} pages`);
        await setCellValue(rowIdx1, colIdx, pages);

        await interaction.editReply(`✅ 記録完了！ ${todayJST()} / ${memberName} / ${pages}ページ`);
        break;
      }

      case 'time': {
        await interaction.deferReply({ flags: 64 });

        const minutes = interaction.options.getInteger('time', true); // 分
        if (minutes < 0) {
          await interaction.editReply('時間は0以上で入力してね！');
          return;
        }

        let values = await getSheetValues();
        await ensureHeaderRow(values);
        values = await getSheetValues();

        const rowIdx1 = await ensureTodayRow(values);
        values = await getSheetValues();

        const colIdx = resolveFixedColumn(memberName, 'time');
        await ensureHeaderLabel(values, colIdx, `${memberName} time(min)`);
        await setCellValue(rowIdx1, colIdx, minutes);

        await interaction.editReply(`⏱️ 記録完了！ ${todayJST()} / ${memberName} / ${minutes} 分`);
        break;
      }

      default:
        return;
    }
  } catch (err) {
    console.error(err);
    if (interaction.isRepliable()) {
      try {
        await interaction.editReply('⚠️ コマンド処理でエラーが発生しました。');
      } catch {
        await interaction
          .reply({ content: '⚠️ コマンド処理でエラーが発生しました。', flags: 64 })
          .catch(() => {});
      }
    }
  }
});

client.login(process.env.DISCORD_TOKEN);
