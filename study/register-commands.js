// register-commands.js
import 'dotenv/config';
import { REST, Routes, SlashCommandBuilder } from 'discord.js';
// ① コマンド定義
const commands = [
  //  /study
  new SlashCommandBuilder()
    .setName('study')
    .setDescription('今日読んだページ数を記録します')
    .addIntegerOption(option =>
      option
        .setName('pages')
        .setDescription('ページ数を入力')
        .setRequired(true)
    )
    .toJSON(),
  // /time
  new SlashCommandBuilder()
    .setName('time')
    .setDescription('今日の勉強時間を記録します')
    .addIntegerOption(option =>
      option
        .setName('time')
        .setDescription('時間を入力(分)')
        .setRequired(true)
    )
    .toJSON()
];

// ② Discord API に登録
const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);

async function main() {
  const { DISCORD_CLIENT_ID, DISCORD_GUILD_ID } = process.env;
  if (!process.env.DISCORD_TOKEN || !DISCORD_CLIENT_ID || !DISCORD_GUILD_ID) {
    console.error('環境変数が不足しています。DISCORD_TOKEN / DISCORD_CLIENT_ID / DISCORD_GUILD_ID を確認してください。');
    process.exit(1);
  }

  try {
    console.log('⌛ コマンドをDiscordに登録中...');
    await rest.put(
      Routes.applicationGuildCommands(DISCORD_CLIENT_ID, DISCORD_GUILD_ID),
      { body: commands }
    );
    console.log('✅ コマンド登録完了！');
  } catch (err) {
    console.error('❌ 登録中にエラー:', err);
  }
}

main();
