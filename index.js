const { Client, GatewayIntentBits, REST, Routes, SlashCommandBuilder } = require('discord.js');

// ── Config ───────────────────────────────────────────────────────────────────
const TOKEN     = process.env.DISCORD_TOKEN;  // Bot token from Discord Developer Portal
const CLIENT_ID = process.env.CLIENT_ID;      // Application ID from Developer Portal

const TOTAL_TURNS = 10;

// ── Game state (one game per server) ─────────────────────────────────────────
// games is a Map of guildId -> game object
// game = {
//   pitcherId: string,
//   batterId:  string,
//   turn:      number,   // 1–10
//   pending:   { number, channelId } | null,
//   history:   [{ pitch, swing, diff }],
// }
const games = new Map();

// ── Result from diff ─────────────────────────────────────────────────────────
function getResult(diff) {
  if (diff <=   9) return { label: 'HR',  emoji: '🏠', points: 5 };
  if (diff <=  11) return { label: '3B',  emoji: '🔺', points: 4 };
  if (diff <=  41) return { label: '2B',  emoji: '✌️',  points: 3 };
  if (diff <= 135) return { label: '1B',  emoji: '1️⃣',  points: 2 };
  if (diff <= 178) return { label: 'BB',  emoji: '🚶', points: 1 };
  if (diff <= 248) return { label: 'DFO', emoji: '🌊', points: 0 };
  if (diff <= 313) return { label: 'WGO', emoji: '🌬️',  points: 0 };
  if (diff <= 333) return { label: 'SFO', emoji: '🏃', points: 0 };
  if (diff <= 423) return { label: 'K',   emoji: '❌', points: 0 };
  return                 { label: 'PGO', emoji: '⛳', points: 0 };
}

// ── Scoreboard string ─────────────────────────────────────────────────────────
function scoreboard(g) {
  if (g.history.length === 0) return '';
  const rows = g.history.map((h, i) => {
    const r = getResult(h.diff);
    const pts = r.points > 0 ? ` · **+${r.points} pts**` : '';
    return `Turn ${i + 1}: pitch **${h.pitch}** · swing **${h.swing}** · diff **${h.diff}** · ${r.emoji} ${r.label}${pts}`;
  });
  const avg      = (g.history.reduce((sum, h) => sum + h.diff, 0) / g.history.length).toFixed(1);
  const totalPts = g.history.reduce((sum, h) => sum + getResult(h.diff).points, 0);
  return (
    `\n\n📋 **Scoreboard**\n` +
    rows.join('\n') +
    `\n\nAverage diff: **${avg}** · Total points: **${totalPts}**`
  );
}

// ── Register slash commands globally ─────────────────────────────────────────
async function registerCommands() {
  const startgame = new SlashCommandBuilder()
    .setName('startgame')
    .setDescription('Start a 10-turn pitch/swing session and assign roles')
    .addUserOption(opt =>
      opt.setName('pitcher')
        .setDescription('The user who will pitch each turn')
        .setRequired(true)
    )
    .addUserOption(opt =>
      opt.setName('batter')
        .setDescription('The user who will swing each turn')
        .setRequired(true)
    );

  const endgame = new SlashCommandBuilder()
    .setName('endgame')
    .setDescription('End the current game session early');

  const pitch = new SlashCommandBuilder()
    .setName('pitch')
    .setDescription('Throw your number for this turn (Pitcher only)')
    .addIntegerOption(opt =>
      opt.setName('value')
        .setDescription('Your pitch (1–1000)')
        .setRequired(true)
        .setMinValue(1)
        .setMaxValue(1000)
    );

  const swing = new SlashCommandBuilder()
    .setName('swing')
    .setDescription('Swing at the pitch (Batter only)')
    .addIntegerOption(opt =>
      opt.setName('value')
        .setDescription('Your swing (1–1000)')
        .setRequired(true)
        .setMinValue(1)
        .setMaxValue(1000)
    );

  const status = new SlashCommandBuilder()
    .setName('status')
    .setDescription('Show the current game status and scoreboard');

  const rest = new REST({ version: '10' }).setToken(TOKEN);

  // Global registration — works in all servers (takes up to 1 hour to propagate)
  await rest.put(Routes.applicationCommands(CLIENT_ID), {
    body: [startgame, endgame, pitch, swing, status].map(c => c.toJSON()),
  });
  console.log('✅ Commands registered globally: /startgame /endgame /pitch /swing /status');
}

// ── Bot ───────────────────────────────────────────────────────────────────────
const client = new Client({ intents: [GatewayIntentBits.Guilds] });

client.once('ready', () => console.log(`🤖 Logged in as ${client.user.tag}`));

client.on('interactionCreate', async interaction => {
  if (!interaction.isChatInputCommand()) return;
  const { commandName } = interaction;
  const guildId  = interaction.guildId;
  const userId   = interaction.user.id;
  const userName = interaction.user.username;

  // Retrieve this server's game (may be undefined)
  const game = games.get(guildId);

  // ── /startgame ──────────────────────────────────────────────────────────────
  if (commandName === 'startgame') {
    if (game) {
      await interaction.reply({
        content: `⚠️ A game is already in progress (turn ${game.turn}/${TOTAL_TURNS}). Use \`/endgame\` to cancel it first.`,
        ephemeral: true,
      });
      return;
    }

    const pitcher = interaction.options.getUser('pitcher');
    const batter  = interaction.options.getUser('batter');

    if (pitcher.id === batter.id) {
      await interaction.reply({
        content: `⚠️ The Pitcher and Batter must be different users.`,
        ephemeral: true,
      });
      return;
    }

    games.set(guildId, {
      pitcherId: pitcher.id,
      batterId:  batter.id,
      turn:      1,
      pending:   null,
      history:   [],
    });

    await interaction.reply({
      content:
        `⚾ **Game started! ${TOTAL_TURNS} turns.**\n\n` +
        `🟡 **Pitcher:** <@${pitcher.id}>\n` +
        `🔵 **Batter:** <@${batter.id}>\n\n` +
        `<@${pitcher.id}> — throw the first pitch with \`/pitch\`!`,
    });
    return;
  }

  // ── /endgame ────────────────────────────────────────────────────────────────
  if (commandName === 'endgame') {
    if (!game) {
      await interaction.reply({ content: `⚠️ No game is currently running.`, ephemeral: true });
      return;
    }

    const board = scoreboard(game);
    games.delete(guildId);

    await interaction.reply({
      content: `🛑 Game ended early by <@${userId}>.` + board,
    });
    return;
  }

  // ── /status ─────────────────────────────────────────────────────────────────
  if (commandName === 'status') {
    if (!game) {
      await interaction.reply({ content: `No game is currently running. Use \`/startgame\` to begin.`, ephemeral: true });
      return;
    }

    const waitingFor = game.pending
      ? `Waiting for **Batter** <@${game.batterId}> to \`/swing\`.`
      : `Waiting for **Pitcher** <@${game.pitcherId}> to \`/pitch\`.`;

    await interaction.reply({
      content:
        `⚾ **Game in progress — Turn ${game.turn}/${TOTAL_TURNS}**\n` +
        `🟡 Pitcher: <@${game.pitcherId}> · 🔵 Batter: <@${game.batterId}>\n` +
        waitingFor +
        scoreboard(game),
      ephemeral: true,
    });
    return;
  }

  // ── /pitch ──────────────────────────────────────────────────────────────────
  if (commandName === 'pitch') {
    if (!game) {
      await interaction.reply({ content: `⚠️ No game is running. Use \`/startgame\` to begin.`, ephemeral: true });
      return;
    }
    if (userId !== game.pitcherId) {
      await interaction.reply({ content: `⚠️ Only the assigned Pitcher (<@${game.pitcherId}>) can use \`/pitch\`.`, ephemeral: true });
      return;
    }
    if (game.pending) {
      await interaction.reply({ content: `⚠️ You already pitched **${game.pending.number}** this turn. Waiting for the Batter to \`/swing\`.`, ephemeral: true });
      return;
    }

    const value = interaction.options.getInteger('value');
    game.pending = { number: value, channelId: interaction.channelId };

    // Tell the pitcher privately so the number stays hidden from the batter
    await interaction.reply({
      content: `✅ Pitch of **${value}** locked in — only you can see this!`,
      ephemeral: true,
    });

    // Tell the channel a pitch is ready, without revealing the number
    await interaction.followUp({
      content:
        `⚾ **Turn ${game.turn}/${TOTAL_TURNS}** — <@${game.pitcherId}> has thrown a pitch!\n` +
        `<@${game.batterId}> — swing with \`/swing\`!`,
    });
    return;
  }

  // ── /swing ──────────────────────────────────────────────────────────────────
  if (commandName === 'swing') {
    if (!game) {
      await interaction.reply({ content: `⚠️ No game is running. Use \`/startgame\` to begin.`, ephemeral: true });
      return;
    }
    if (userId !== game.batterId) {
      await interaction.reply({ content: `⚠️ Only the assigned Batter (<@${game.batterId}>) can use \`/swing\`.`, ephemeral: true });
      return;
    }
    if (!game.pending) {
      await interaction.reply({ content: `⚠️ No pitch has been thrown yet. Waiting for <@${game.pitcherId}> to \`/pitch\`.`, ephemeral: true });
      return;
    }

    const swingValue  = interaction.options.getInteger('value');
    const pitchValue  = game.pending.number;
    const rawDiff     = Math.abs(pitchValue - swingValue);
    const wrapDiff    = 1000 - rawDiff;
    const diff        = Math.min(rawDiff, wrapDiff);
    const result      = getResult(diff);

    game.history.push({ pitch: pitchValue, swing: swingValue, diff });
    game.pending = null;

    const currentTurn = game.turn;
    const isLastTurn  = currentTurn === TOTAL_TURNS;
    const pointsLine  = result.points > 0 ? ` · **+${result.points} pts**` : '';

    let msg =
      `⚾ **Turn ${currentTurn}/${TOTAL_TURNS} Result**\n\n` +
      `🟡 Pitch: **${pitchValue}** · 🔵 Swing: **${swingValue}**\n` +
      `Diff: **${diff}** · ${result.emoji} **${result.label}**${pointsLine}`;

    if (isLastTurn) {
      msg += `\n\n🏁 **Game over!** All ${TOTAL_TURNS} turns complete.` + scoreboard(game);
      games.delete(guildId);
    } else {
      game.turn += 1;
      msg += `\n\n<@${game.pitcherId}> — throw turn ${game.turn} with \`/pitch\`!`;
    }

    await interaction.reply({ content: msg });
    return;
  }
});

// ── Start ─────────────────────────────────────────────────────────────────────
(async () => {
  await registerCommands();
  await client.login(TOKEN);
})();
