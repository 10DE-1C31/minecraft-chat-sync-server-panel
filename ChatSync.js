const {Client, GatewayIntentBits, Partials, ChannelSelectMenuBuilder, ChannelType, ActionRowBuilder, EmbedBuilder} = require('discord.js');
const fs = require(`fs`);
const WebSocket = require(`ws`);
const path = require(`path`);
const crypto = require(`crypto`);
const http = require(`http`);
const pingModule = import(`mc-server-ping`);
const sharp = require(`sharp`);
require(`dotenv`).config();

let syncConfig = {};

const defaultChatSyncConfig = {
    "websocketPort": "38200",
    "chatSyncGuildId": "",
    "chatSyncChannel": "",
    "chatWebhookUrl": "",
    "serverWebhookUrl": "",
    "syncEnabled": true,
    "setupLocked": false,
    "toggleLocked": false,
    "mod-optionsLocked": false,
    "optionsLocked": false,
    "capLocked": false,
    "helpLocked": false,
    "testLocked": false,
    "reconnectLocked": false,
    "skinLocked": false,
    "statusLocked": false,
    "monitorLocked": false,
    "cacheLocked": false,
    "optionsLocked": false,
    "change-portLocked": false,
    "monitorLocked": false,
    "cmdPermsUnmetPrompt": true,
    "fallbackCmdLockState": false,
    "chatSyncCacheChannelId": "",
    "useSkinCaching": true,
    "skinCacheMode": "discord",
    "skinUrlTemplate": "",
    "skinCacheExpiryTimeoutMinutes": 15,
    "skinCacheDir": "",
    "skinPublicBaseUrl": "",
    "skinServerPort": "",
    "commandPrefix": "%",
    "monitorAddress": "",
    "monitorPort": "25565",
    "monitorDisplayName": "",
    "monitorIntervalSeconds": "15",
    "monitorChannelId": "",
    "monitorMessageId": "",
    "notifyOnModStatus": true,
    "maxSkinCache": 100,
    "syncReactions": true,
}

const EDITABLE_SETTINGS = new Set([
    "websocketPort",
    "cmdPermsUnmetPrompt",
    "fallbackCmdLockState",
    "chatSyncCacheChannelId",
    "useSkinCaching",
    "skinCacheMode",
    "skinUrlTemplate",
    "skinCacheExpiryTimeoutMinutes",
    "skinPublicBaseUrl",
    "skinServerPort",
    "notifyOnModStatus",
    "maxSkinCache",
    "syncReactions",
]);

const capabilities = [
    `core:chat`, `core:join`, `core:leave`, `core:death`, `core:advancement`,
    `core:discord_chat`,

    `config:configQuery`,
    `config:configWrite`,

    `cfgKey:forwardChat`,
    `cfgKey:forwardJoinLeave`,
    `cfgKey:forwardDeaths`,
    `cfgKey:forwardAdvancements`,

    `cfgKey:chatSyncWebPort`
]

const core_capabilities = Object.freeze([
    `core:chat`, `core:join`, `core:leave`, `core:death`, `core:advancement`,
    `core:discord_chat`,
]);

const GROUP_VERSIONS = {
    'core': 'v0.1.0',
    'config': 'v0.2.0',
    'cfgKey': 'v0.2.0',
};

const chatsyncConfigPath = path.join(__dirname, `chatsync-config.json`);

function readConfigs() {
    try {
        if (fs.existsSync(chatsyncConfigPath)) {
            syncConfig = { ...defaultChatSyncConfig, ...JSON.parse(fs.readFileSync(chatsyncConfigPath, `utf-8`)) };
        } else {
            syncConfig = { ...defaultChatSyncConfig };
            fs.writeFileSync(chatsyncConfigPath, JSON.stringify(syncConfig, null, 2));
        }
    } catch (err) {
        console.error(`Error loading config:`, err);
    }
}

function buildTemplateUrl(template, username, uuid) {
    return template
    .replaceAll('${uuid}', encodeURIComponent(uuid || ''))
    .replaceAll('${username}', encodeURIComponent(username || ''));
}

function saveSyncConfig() {
    fs.writeFileSync(chatsyncConfigPath, JSON.stringify(syncConfig, null, 2));
}

const skinCache = new Map();

function skinDir() {
    return syncConfig.skinCacheDir || path.join(__dirname, `skins`);
}

function getSkinBaseUrl() {
    let base = String(syncConfig.skinPublicBaseUrl || ``).trim();
    if (!base) return ``;
    if (!/^https?:\/\//i.test(base)) base = `http://${base}`;
    return base.replace(/\/+$/, ``);
}

async function resolveMojangSkin(username, uuid) {
    let realUuid = (uuid || ``).replace(/-/g, ``);
    if (realUuid.length !== 32) {
        const lookup = await fetch(`https://api.mojang.com/users/profiles/minecraft/${username}`);
        if (!lookup.ok) throw new Error(`Player not found`);
        realUuid = (await lookup.json()).id;
    }
    const res = await fetch(`https://sessionserver.mojang.com/session/minecraft/profile/${realUuid}`);
    if (!res.ok) throw new Error(`Profile not found`);
    const profile = await res.json();
    const tex = profile.properties.find(p => p.name === `textures`);
    if (!tex) throw new Error(`No textures`);
    const decoded = JSON.parse(Buffer.from(tex.value, `base64`).toString(`utf-8`));
    return decoded.textures.SKIN.url;
}

async function downloadAndCropHead(skinUrl) {
    const skinRes = await fetch(skinUrl);
    const buffer = Buffer.from(await skinRes.arrayBuffer());

    const baseHead = await sharp(buffer)
        .extract({ left: 8, top: 8, width: 8, height: 8 })
        .resize(128, 128, { kernel: `nearest` })
        .toBuffer();

    const hatLayer = await sharp(buffer)
        .extract({ left: 40, top: 8, width: 8, height: 8 })
        .resize(128, 128, { kernel: `nearest` })
        .toBuffer();

    const composited = await sharp(baseHead)
        .composite([{ input: hatLayer, blend: `over` }])
        .toBuffer();

    return sharp(composited)
        .extend({ top: 26, bottom: 26, left: 26, right: 26,
                  background: { r: 0, g: 0, b: 0, alpha: 0 } })
        .toFormat(`png`)
        .toBuffer();
}

async function storeHeadLocal(username, headBuffer) {
    const dir = skinDir();
    await fs.promises.mkdir(dir, { recursive: true });

    const png = path.join(dir, `${username}.png`);
    const tmp = `${png}.${process.pid}.tmp`;
    await fs.promises.writeFile(tmp, headBuffer);
    await fs.promises.rename(tmp, png);

    const base = getSkinBaseUrl();
    if (!base) return null;

    const hash = crypto.createHash(`sha1`).update(headBuffer).digest(`hex`).slice(0, 8);
    return `${base}/skins/${encodeURIComponent(username)}.png?v=${hash}`;
}

async function storeHeadDiscord(username, headBuffer) {
    const cacheChannel = client.channels.cache.get(syncConfig.chatSyncCacheChannelId)
        || await client.channels.fetch(syncConfig.chatSyncCacheChannelId).catch(() => null);
    if (!cacheChannel) return null;

    const cached = skinCache.get(username);
    if (cached) {
        const messages = await cacheChannel.messages.fetch({ limit: 100 });
        const oldMsg = messages.find(m => m.content === `Skin cache: ${username}`);
        if (oldMsg) await oldMsg.delete().catch(() => {});
    }

    const msg = await cacheChannel.send({
        content: `Skin cache for: ${username}`,
        files: [{ attachment: headBuffer, name: `${username}.png` }]
    });
    return msg.attachments.first().url.split(`?`)[0];
}

async function getDiscordCachedSkin(username, uuid) {
    readConfigs();
    const ttl = (Number(syncConfig.skinCacheExpiryTimeoutMinutes) || 15) * 60 * 1000;
    const mode = syncConfig.skinCacheMode || `disabled`;
    const fallback = `https://mc-heads.net/avatar/${encodeURIComponent(uuid)}/128`;
    if (mode === `disabled`) return null;

    if (mode === `url`) {
        const template = syncConfig.skinUrlTemplate;
        if (!template) {
            console.warn(`[Skin cache] Mode set to URL, but no URL provided. using fallback.`)
        }

        const url = buildTemplateUrl(template, username, uuid);
        skinCache.set(username, {url, lastChecked: Date.now(), mojangUrl: null});
        return url;
    }

    const cached = skinCache.get(username);
    if (cached && (Date.now() - cached.lastChecked < ttl)) {
        return cached.url;
    }

    try {
        const mojangUrl = await resolveMojangSkin(username, uuid);

        if (cached && cached.mojangUrl === mojangUrl) {
            cached.lastChecked = Date.now();
            return cached.url;
        }

        const head = await downloadAndCropHead(mojangUrl);

        let url = null;
        if (mode === `local`) {
            url = await storeHeadLocal(username, head);
        } else if (mode === `discord`) {
            url = await storeHeadDiscord(username, head);
        } else {
            throw new Error(`unknown skinCacheMode: ${mode}. Assuming disabled.`);
        }

        if (!url) {
            return fallback;
        }

        skinCache.set(username, { url, lastChecked: Date.now(), mojangUrl });
        if (skinCache.size > syncConfig.maxSkinCache) {
            skinCache.delete(skinCache.keys().next().value);
        }
        return url;

    } catch (err) {
        console.error(`[Skin Cache Error] ${username}:`, err.message);
        return fallback;
    }
}

let negotiated = false;
let v01 = false;
let agreed = new Set();
let modInfo = { modVersion: null, mcVersion: null, schema: null };
let modUnknownFeatures = [];

function isConnected() { return negotiated || v01; }
function canSend(type) { return agreed.has(type); }
function socketIsOpen() {
    return [...wss.clients].some(c => c.readyState === WebSocket.OPEN);
}

async function handleCap(Message, args) {
    const FEATURE_GROUPS = getGroups();

    if (args.length > 0 && args[0].toLowerCase() !== `all`) {
        const groupKey = args[0].toLowerCase();
        const group = FEATURE_GROUPS[groupKey];

                if (args[0]?.toLowerCase() === `help`) {
                    return Message.reply({
                        embeds: [{
                            title: `${syncConfig.commandPrefix}cap help`,
                            description: 
                                `\`\`\`Usage:\n` +
                                    `================\n`+
                                    `${syncConfig.commandPrefix}cap           shows if any groups need attention\n` +
                                    `${syncConfig.commandPrefix}cap all       lists all groups and their status\n` +
                                    `${syncConfig.commandPrefix}cap <group>   shows all features in a group\n\n` +
                                    `[ OK ] => This group or feature is fully supported\n` +
                                    `[ !! ] => This group is partially supported\n` + 
                                    `[    ] => This group or feature is not supported` +
                                `\`\`\``,
                            color: 0x202020,
                        }],
                    });
                }

        if (!group) {
            return Message.reply(
                `Unknown group: \`${groupKey}\`.\n` +
                `Groups: ${Object.keys(FEATURE_GROUPS).map(g => `\`${g}\``).join(`, `)}`
            );
        }

        const status = getGroupStatus(group);
            
        const embedColor = status === `full` ? 0x00cc66 
                        : status === `partial` ? 0xffcc00 
                        : 0xff8800;

        const statusLine = status === `full` ? `Supported`
                        : status === `partial` ? `Partially supported (needs a later version for all features`
                        : `**Not supported** ${group.minModVersion ? `(needs mod ${group.minModVersion} or above)` : `(needs a later version)`}`;

        const lines = [
            `**${groupKey}**`,
            ``,
            statusLine,
        ];

        if (group.features.length > 0) {
            lines.push(``, `Features in this group:`);
            for (const f of group.features) {
                lines.push(`  ${agreed.has(f) ? `\`[ OK ]\` ` : `\`[    ]\` `} \`${f}\``);
            }
        }

        if (status === `none`) {
            lines.push(
                ``,
                v01
                    ? `This feature requires ${group.minModVersion ? `${group.minModVersion}+` : `a later version`}.`
                    : `Currently on mod v${modInfo.modVersion}. This group requires ${group.minModVersion ? `${group.minModVersion} or above` : `a later version`}.`
            );
        }

        return Message.reply({
            embeds: [{
                title: `Capabilities`,
                description: lines.join(`\n`),
                color: embedColor,
            }],
        });
    }

    if (!isConnected()) {
        return Message.reply({
            embeds: [{
                title: `${syncConfig.commandPrefix}cap help`,
                    description: 
                    `\`\`\`` +
                    `[ERROR]\n` +
                    `Capability information could not be accessed because the Minecraft server is not connected.` +
                    `\`\`\``,
                color: 0x202020,
            }],
        });
    }

    const showAll = args[0]?.toLowerCase() === `all`;
    const statusLine = v01
        ? `v0.1 detected (no reply from \`cap\`).`
        : `Mod \`v${modInfo.modVersion}\` (MC ${modInfo.mcVersion})`;

    const groupKeys = Object.keys(FEATURE_GROUPS);
    const keyWidth = Math.max(...groupKeys.map(k => k.length));

    const allStatus = groupKeys.map(gk => ({
        key: gk,
        group: FEATURE_GROUPS[gk],
        status: getGroupStatus(FEATURE_GROUPS[gk])
    }));

    const toShow = showAll ? allStatus : allStatus.filter(s => s.status !== `full`);

    if (toShow.length === 0) {
        return Message.reply({
            embeds: [{
                title: `Capabilities`,
                description:
                    `${statusLine}\n\n` +
                    `All features in ${groupKeys.length} known groups are supported.` +
                    `\n\nRun ${syncConfig.commandPrefix}cap all for the full list.`,
                color: 0x00cc66,
            }],
        });
    }

    const lines = toShow.map(s => {
        const mark = s.status === `full` ? `[ OK ]` 
                : s.status === `partial` ? `[ !! ]` 
                : `[    ]`;
                    
        const paddedKey = s.key.padEnd(keyWidth, ` `);
            
        let suffix = ``;
        if (s.status === `none`) {
            suffix = s.group.minModVersion ? ` (needs mod ${s.group.minModVersion}+)` : ` (requires later version)`;
        } else if (s.status === `partial`) {
            suffix = ` (partial support)`;
        }
            
        return `${mark} ${paddedKey}${suffix}`;
    });

    const body = '```\n' + lines.join('\n') + '\n```';
    const footer = showAll
        ? `Run \`${syncConfig.commandPrefix}cap <group>\` for details.`
        : `${toShow.length} of ${groupKeys.length} groups incomplete. Run \`${syncConfig.commandPrefix}cap all\` for the full list or \`${syncConfig.commandPrefix}cap <group>\` for details.`;

    return Message.reply({
        embeds: [{
            title: `Capabilities`,
            description: `${statusLine}\n\n${body}\n\n${footer}`,
            color: v01 ? 0xffcc00 : 0x00cc66,
        }],
    });
}


function getGroupStatus(group) {
    if (group.features.length === 0) return `none`;
    const supportedCount = group.features.filter(f => agreed.has(f)).length;
        
    if (supportedCount === group.features.length) return `full`;
    if (supportedCount > 0) return `partial`;
    return `none`;
}

function resolveEmojiForMC(emoji) {
    if (emoji.id) return `:${emoji.name}:`;
    return emoji.name;
}


function getGroups() {
    return {
        core: {
            features: [...core_capabilities],
            minModVersion: GROUP_VERSIONS.core
        },
        config: {
            features: capabilities.filter(c => c.startsWith(`config:`)),
            minModVersion: GROUP_VERSIONS.config
        },
        cfgkey: {
            features: capabilities.filter(c => c.startsWith(`cfgKey:`)),
            minModVersion: GROUP_VERSIONS.cfgKey
        }
    };
}

const RESTART_REQUIRED = new Set([`websocketPort`, `skinServerPort`, `skinServerAddress`]);

function buildReactionSnippet(msg) {
    let text = msg.content || ``;
    if (!text && msg.attachments.size > 0) {
        text = `[${msg.attachments.first().name}]`;
    }
    if (!text && msg.embeds.length > 0) {
        text = `[embed]`;
    }
    if (!text) text = `[message]`;

    text = text.replace(/\s+/g, ` `).trim();
    if (text.length > 60) text = text.slice(0, 59) + `...`;
    return text;
}

async function postModStatus(connected, info = null) {
    readConfigs();
    if (!syncConfig.notifyOnModStatus) return;
    if (!syncConfig.serverWebhookUrl) return;

    const content = connected
        ? `\`\`\`Mod connected${info?.modVersion ? ` — v${info.modVersion} (MC ${info.mcVersion})` : ``}\`\`\``
        : `\`\`\`Mod disconnected\`\`\``;

    await fetch(syncConfig.serverWebhookUrl, {
        method: `POST`,
        headers: { 'Content-Type': `application/json` },
        body: JSON.stringify({
            username: `Server message`,
            content,
        }),
    }).catch(() => {});
}

function formatSettingsList() {
    return [...EDITABLE_SETTINGS].map(k => {
        const v = syncConfig[k];
        const shown = /webhookurl|password|secret/i.test(k)
            ? (v ? `[set]` : `(empty)`)
            : JSON.stringify(v);
        const r = RESTART_REQUIRED.has(k) ? ` (restart required)` : ``;
        return `${k} = ${shown}${r}`;
    }).join(`\n`);
}

function applySetting(key, raw) {
    const cur = syncConfig[key];
    let value = raw;

    if (typeof cur === `boolean`) {
        if (raw !== `true` && raw !== `false`) {
            return { ok: false, error: `Value must be true or false.` };
        }
        value = raw === `true`;
    } else if (typeof cur === `number`) {
        const n = Number(raw);
        if (!Number.isFinite(n)) return { ok: false, error: `Value must be a number.` };
        value = n;
    }

    if (key === `skinCacheMode` && ![`discord`, `local`, `url`, `disabled`].includes(value)) {
        return { ok: false, error: `skinCacheMode must be: discord, local, url, disabled` };
    }

    if (key === `skinUrlTemplate`) {
        if (typeof raw !== `string` || raw.length === 0) {
            return {ok: false, error:`Skin URL cannot be empty`};
        }

        if (!raw.includes('${uuid}') && !raw.includes('${username}')) {
            return { ok: false, error: 'Skin URL must contain ${uuid} or ${username}' };
        }

        if (!/^https?:\/\//i.test(raw)) {
            return { ok: false, error: `skinUrlTemplate must start with http:// or https://` };
        }
    }

    if (key === `websocketPort` || key === `skinServerPort`) {
        if (raw !== ``) {
            const n = Number(raw);
            if (!Number.isInteger(n) || n < 1 || n > 65535) {
                return { ok: false, error: `Port must be an integer 1–65535.` };
            }
            value = String(n);
        } else {
            value = ``;
        }
    }

    if (key === `chatSyncCacheChannelId` && raw !== `` && !/^\d{17,20}$/.test(raw)) {
        return { ok: false, error: `Channel ID must be a number.` };
    }

    syncConfig[key] = value;
    saveSyncConfig();
    return { ok: true, value };
}


const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildMessageReactions,
    ],
    partials: [
        Partials.Message,
        Partials.Reaction,
        Partials.Channel,
        Partials.User,
    ],
});

client.once(`clientReady`, async () => {
    console.log(`[Discord] Logged in as ${client.user.tag}`);

    const mode = syncConfig.skinCacheMode || `discord`;

    if (mode === `discord`) {
        const cacheChannel = client.channels.cache.get(syncConfig.chatSyncCacheChannelId);
        if (cacheChannel) {
            try {
                const messages = await cacheChannel.messages.fetch({ limit: syncConfig.maxSkinCache });
                messages.forEach(msg => {
                    if (msg.attachments.size > 0) {
                        const match = msg.content.match(/Skin cache for: (.*)/);
                        if (match && match[1]) {
                            const username = match[1];
                            const cleanUrl = msg.attachments.first().url.split(`?`)[0];
                            skinCache.set(username, {
                                url: cleanUrl,
                                lastChecked: 0,
                                mojangUrl: null
                            });
                        }
                    }
                });
                console.log(`[Cache] Loaded ${skinCache.size} skins from Discord.`);
            } catch (err) {
                console.error(`Failed to load skin cache:`, err.message);
            }
        }
    }

    if (mode === `local`) {
        try {
            const dir = skinDir();
            const base = getSkinBaseUrl();
            if (base && fs.existsSync(dir)) {
                for (const f of fs.readdirSync(dir)) {
                    if (!f.endsWith(`.png`)) continue;
                    const username = f.slice(0, -4);
                    const buf = fs.readFileSync(path.join(dir, f));
                    const hash = crypto.createHash(`sha1`).update(buf).digest(`hex`).slice(0, 8);
                    skinCache.set(username, {
                        url: `${base}/skins/${encodeURIComponent(username)}.png?v=${hash}`,
                        lastChecked: 0,
                        mojangUrl: null
                    });
                }
                console.log(`[Cache] Preloaded ${skinCache.size} local skins.`);
            }
        } catch (err) {
            console.error(`[Cache] Local preload failed:`, err.message);
        }
    }

    if (syncConfig.monitorAddress && syncConfig.monitorChannelId && syncConfig.monitorMessageId) {
        console.log(`[Monitor] Resuming in <#${syncConfig.monitorChannelId}>...`);
        await monitorTick();
        startMonitorLoop();
    }
});

    client.on(`messageReactionAdd`, async (reaction, user) => {
        try {
            if (user.bot) return;
            readConfigs();
            if (!syncConfig.syncReactions) return;
            if (!syncConfig.syncEnabled) return;
            if (!syncConfig.chatSyncChannel) return;
            if (!socketIsOpen() || !isConnected()) return;
            if (!canSend(`core:discord_chat`)) return;

            const msg = reaction.message.partial ?
            await reaction.message.fetch() :
            reaction.message;

            if (msg.channel.id !== syncConfig.chatSyncChannel) return;

            if (msg.webhookId) return;

            const emoji = resolveEmojiForMC(reaction.emoji);
            const reactor = (user.member?.displayName ?? user.username).slice(0, 16);
            const author = msg.author
                ? (msg.member?.displayName ?? msg.author.username)
                : `unknown`;
            const snippet = buildReactionSnippet(msg);

            const payload = JSON.stringify({
                type: `discord_chat`,
                username: reactor,
                message: `${emoji} reacted to ${author}: "${snippet}"`,
            });

            for (const c of wss.clients) {
                if (c.readyState === WebSocket.OPEN) c.send(payload);
            }
        } catch (err) {
            console.error(`[Reaction] failed:`, err.message);
        }
    });

    client.on(`interactionCreate`, async(interaction) => {
        if(!interaction.isChannelSelectMenu()) return;
            
        if(interaction.customId === `ch-select`){
            readConfigs();

            const isAdmin = 
            interaction.guild?.ownerId === interaction.user.id ||
            interaction.memberPermissions?.has(`ManageGuild`) ||
            interaction.memberPermissions?.has(`Administrator`);

            if (!isAdmin) {
                return interaction.reply({
                    content: `[Error] You need the [Manage Server] permission to set the chat sync channel.`
                })
            }

            const selectedChannelId = interaction.values[0];
            const selectedChannel = client.channels.cache.get(selectedChannelId);
            if (!selectedChannel) return interaction.reply({ content: `Channel not found.`});

            try {
                const chatWebhook = await selectedChannel.createWebhook({
                    name: `[Chat Sync] Player chat webhook`,
                });

                const serverWebhook = await selectedChannel.createWebhook({
                    name: `[Chat Sync] Server messages webhook`,
                });

                syncConfig.chatSyncChannel = selectedChannelId;
                syncConfig.chatWebhookUrl = chatWebhook.url; 
                syncConfig.serverWebhookUrl = serverWebhook.url; 
                saveSyncConfig();

                await interaction.reply({ 
                    content: `Synced channel set to <#${selectedChannelId}>!`, 
                });
            } catch (err) {
                console.error(`Failed to create webhook:`, err);
                await interaction.reply({ 
                    content: `Failed to create webhook. Is the \`Manage Webhooks\` permission granted?`, 
                });
            }
        }

        if(interaction.customId === `cache-select`){
            readConfigs();

            const isAdmin = 
            interaction.guild?.ownerId === interaction.user.id ||
            interaction.memberPermissions?.has(`ManageGuild`) ||
            interaction.memberPermissions?.has(`Administrator`);

            if (!isAdmin) {
                return interaction.reply({
                    content: `[ Error ] You do not have the permissions to set the cache channel.`
                })
            }

            const selectedChannelId = interaction.values[0];
            const selectedChannel = client.channels.cache.get(selectedChannelId);
            if (!selectedChannel) return interaction.reply({ content: `Channel not found.`});

            syncConfig.chatSyncCacheChannelId = selectedChannelId;
            saveSyncConfig();

            await interaction.reply({ 
                content: `Cache channel set to <#${selectedChannelId}>!`, 
            });
        }
    });

    client.on(`messageCreate`, async(Message) => {
        if(Message.author.bot) return;
        if (!Message.guildId) return;

        readConfigs();
            if (Message.content.startsWith(syncConfig.commandPrefix)) {
                const args = Message.content.slice(syncConfig.commandPrefix.length).trim().split(/ +/);
                const cmd = args.shift()?.toLowerCase();

                if (!cmd) return;

                if (cmd === `cmdlock`) {
                    const isAllowed =
                        Message.guild.ownerId === Message.author.id ||
                        Message.member.permissions.has(`ManageGuild`) ||
                        Message.member.permissions.has(`Administrator`);

                    if (!isAllowed) {
                        if (syncConfig.cmdPermsUnmetPrompt === true) {
                            return Message.reply(`You need the [Manage Server] permission to use this command.`);
                        }
                        return;
                    }

                    const lockableCommands = {
                        setup: 'setupLocked',
                        toggle: 'toggleLocked',
                        'mod-options': 'mod-optionsLocked',
                        options: 'optionsLocked',
                        cap: 'capLocked',
                        help: 'helpLocked',
                        test: 'testLocked',
                        reconnect: 'reconnectLocked',
                        skin: 'skinLocked',
                        status: 'statusLocked',
                        monitor: 'monitorLocked',
                        cache: 'cacheLocked',
                        'change-port': 'change-portLocked',
                    };

                    if (args.length === 0) {
                        const embed = new EmbedBuilder()
                            .setTitle(`Command locks`)
                            .addFields(
                                Object.entries(lockableCommands).map(([name, key]) => ({
                                    name,
                                    value: `\`${syncConfig[key]}\``,
                                    inline: true
                                }))
                            )
                            .setFooter({
                                text: `Use ${syncConfig.commandPrefix}cmdlock <command> <true|false> to change.`
                            });

                        return Message.reply({ embeds: [embed] });
                    }

                    const key = args[0].toLowerCase();
                    const valueStr = args[1]?.toLowerCase();
                    const lockKey = lockableCommands[key];

                    if (!lockKey) {
                        return Message.reply(
                            `Invalid command. Available: ${Object.keys(lockableCommands).join(`, `)}`
                        );
                    }

                    if (valueStr !== `true` && valueStr !== `false`) {
                        return Message.reply(`Value must be true (locked) or false (unlocked).`);
                    }

                    syncConfig[lockKey] = valueStr === `true`;
                    saveSyncConfig();

                    return Message.reply(`Set [${key}] to [${syncConfig[lockKey]}]`);
                }

                const cmdLockkey = `${cmd}Locked`;
                const cmdIsLocked = syncConfig[cmdLockkey] !== undefined ? syncConfig[cmdLockkey] : syncConfig.fallbackCmdLockState;

                if (cmdIsLocked === true) {
                    const cmdPermsAllowed = Message.guild.ownerId === Message.author.id || 
                                            Message.member.permissions.has(`ManageGuild`) || 
                                            Message.member.permissions.has(`Administrator`);
                    
                    if (!cmdPermsAllowed) {
                        if (syncConfig.cmdPermsUnmetPrompt === true) {
                            return Message.reply(`\`\`\`The [Manage Server] permission is required to use this command\`\`\``);
                        }
                        return;
                    }
                }

                if (cmd === `reconnect`) {
                    const count = wss?.clients?.size ?? 0;

                    if (count === 0) {
                        return Message.reply(`\`\`\`No mod connected\`\`\``);
                    }

                    for (const c of wss.clients) {
                        try {c.terminate();} catch {};
                    }
                    return Message.reply(`\`\`\`Closed ${count} connection${count === 1 ? `` : `s`}. Mod will reconnect automatically.`)
                }

                if (cmd === `skin`) {
                    const username = args[0];

                    if (!username) {
                        return Message.reply(`\`\`\`Usage: ${syncConfig.commandPrefix}skin <username>\`\`\``);
                    }

                    const mode = syncConfig.skinCacheMode || `disabled`;
                    const url = await getDiscordCachedSkin(username, null);

                    if (!url || url.includes(`/null`)) {
                        return Message.reply(`\`\`\`Could not resolve skin for ${username}\`\`\``)
                    }

                    const embed = new EmbedBuilder()
                    .setTitle(`Skin — ${username}`)
                    .setColor(0x0060ff)
                    .addFields(
                        { name: `Mode`, value: `\`${mode}\``, inline: true },
                        { name: `URL`, value: url ? `\`${url}\`` : `(none — disabled)`, inline: false }
                    );

                    if (url) embed.setThumbnail(url);

                    return Message.reply({embeds: [embed]});
                }

                if (cmd === `setup`) {
                    const select = new ChannelSelectMenuBuilder()
                        .setCustomId(`ch-select`)
                        .setPlaceholder(`Select channel to sync with Minecraft`)
                        .addChannelTypes(ChannelType.GuildText);
                
                    const row = new ActionRowBuilder().addComponents(select);

                    await Message.reply({
                        content: `**Set sync channel**`,
                        components: [row]
                    });
                    return;
                }

                if (cmd === `toggle`) {
                    syncConfig.syncEnabled = !syncConfig.syncEnabled;
                    saveSyncConfig();

                    const status = syncConfig.syncEnabled ? `enabled` : `disabled`;
                    return Message.reply(`\`\`\`Chat sync is now ${status}\`\`\``);
                }

                if (cmd === `test`) {
                    const payload = JSON.stringify({
                        type: `discord_chat`,
                        username: `Debug`,
                        message: `Testing WebSocket connection... If you can see this message in Minecraft the connection is working!`
                    });
                    let sent = false;
                    wss.clients.forEach((client) => {
                        if (client.readyState === WebSocket.OPEN) {
                            client.send(payload);
                            sent = true;
                        }
                    });

                    if (sent) {
                        console.log(`[Debug] Sent test message to Minecraft chat.`);
                    } else {
                        console.log(`[Debug] No Minecraft server connected`);
                    };
                }

                if (cmd === `cap`) {
                    return handleCap(Message, args);
                }

                if (cmd === `mod-options`) {
                    if (!socketIsOpen()) {
                        return Message.reply(`\`\`\`Minecraft server not connected\`\`\``);
                    }

                    if (!isConnected()) {
                        return Message.reply(`\`\`\`Connection initializing. Try again in a few seconds.\`\`\``);
                    }

                    if (args.length === 0) {
                        if (!canSend(`config:configQuery`)) {
                            return Message.reply(`\`\`\`This mod version does not support reading configs.\`\`\``);
                        }

                        const FEATURE_GROUPS = getGroups();  

                        const configPromise = new Promise((resolve, reject) => {
                            global.resolveConfigPromise = resolve;
                            setTimeout(() => {
                                if (global.resolveConfigPromise === resolve) {
                                    global.resolveConfigPromise = null;
                                    reject(new Error(`timeout`));
                                }
                            }, 3000);
                        });

                        let sent = false;
                        wss.clients.forEach((client) => {
                            if (client.readyState === WebSocket.OPEN) {
                                client.send(JSON.stringify({ type: `config` })); 
                                sent = true;
                            }
                        });

                        if (!sent) return Message.reply(`\`\`\`Minecraft server not connected.\`\`\``);

                        try {
                            await configPromise;
                        } catch {
                            return Message.reply(`\`\`\`The mod didn't respond to the config in time. Try ${syncConfig.commandPrefix}mod-options again\`\`\``);
                        }

                        const availableKeys = [...agreed]
                            .filter(f => f.startsWith(`cfgKey:`))
                            .map(f => f.split(`:`)[1]);

                        let configText = `Mod Config\n`;
                        for (const key of availableKeys) {
                            const val = syncConfig[key] !== undefined ? `\`${syncConfig[key]}\`` : `unknown`;
                            configText += `\`${key}\`: ${val}\n`;
                        }
                        
                        return Message.reply(configText);
                    }

                    if (!canSend(`config:configWrite`)) {
                        return Message.reply(`\`\`\`\nThis mod version does not support writing configs.\n\`\`\``);
                    }

                    const key = args[0];
                    const valueStr = args[1];

                    const availableKeys = [...agreed]
                        .filter(f => f.startsWith(`cfgKey:`))
                        .map(f => f.split(`:`)[1]);

                    if (!availableKeys.includes(key)) {
                        if (availableKeys.length === 0) {
                            return Message.reply(`\`\`\`This mod does not have any config keys to change.\`\`\``);
                        }
                        return Message.reply(`\`\`\`Invalid key. Available keys: ${availableKeys.map(k => `${k}`).join(`, `)}\`\`\``);
                    }

                    if (valueStr !== `false` && valueStr !== `true`) {
                        return Message.reply(`\`\`\`Value must be "true" or "false".\`\`\``);
                    }

                    const value = valueStr === `true`;

                    wss.clients.forEach((client) => {
                        if (client.readyState === WebSocket.OPEN) {
                            client.send(JSON.stringify({
                                type: `config`,
                                key: key,
                                value: value
                            }));
                        }
                    });

                    return Message.reply(`Set \`${key}\` to **${value}**.`);
                }

                if (cmd === `cache`) {
                    const sub = args[0]?.toLowerCase();

                    if (sub === `set`) {
                        if (syncConfig.skinCacheMode !== `discord`) {
                        return Message.reply(`Cache channel only used for Discord skin cache mode.`)
                    }
                    const select = new ChannelSelectMenuBuilder()
                        .setCustomId(`cache-select`)
                        .setPlaceholder(`Select channel to cache player heads.`)
                        .addChannelTypes(ChannelType.GuildText);
                
                    const row = new ActionRowBuilder().addComponents(select);

                    await Message.reply({
                        content: `**Set cache channel**`,
                        components: [row]
                    });
                    return;
                    }

                    if (sub === `stats`) {
                        const mode = syncConfig.skinCacheMode || `disabled`;
                        const ttl = Number(syncConfig.skinCacheExpiryTimeoutMinutes) || 15;
                        const dir = skinDir();
                        const base = getSkinBaseUrl();

                        const lines = [ `[ Skin Cache ]`,
                        `   Mode: ${mode}`,
                        `   Entries: ${skinCache.size} / ${syncConfig.maxSkinCache}`,
                        `   TTL: ${ttl} min`,
                        ];

                        if (mode === `local`) {
                            lines.push(`Directory: ${dir}`);
                            lines.push(`Public URL: ${base || `(unset)`}`);
                        }

                        else if (mode === `discord`) {
                            lines.push(`    Cache channel: ${syncConfig.chatSyncCacheChannelId ? `#<${syncConfig.chatSyncCacheChannelId}>` : `(unset)`}`)
                        }

                        else if (mode === `disabled`) {
                            lines.push(`    Disabled.`)
                        }

                        return Message.reply(`\`\`\`${lines.join(`\n`)}\`\`\``);
                    }

                    if (sub === `clear`) {
                        const count = skinCache.size;
                        skinCache.clear();
                        return Message.reply(`\`\`\`Cleared ${count} skin cache entr${count === 1 ? `y` : `ies`}\`\`\``)
                    }

                    return Message.reply(`\`\`\`Usage:\n${syncConfig.commandPrefix}cache set\n${syncConfig.commandPrefix}cache stats\n${syncConfig.commandPrefix}cache clear\`\`\``);
                }

                if (cmd === `options`) {
                    if (args.length === 0) {
                        return Message.reply(`\`\`\`${formatSettingsList()}\`\`\``);
                    }

                    const key = args[0];
                    const raw = args.slice(1).join(` `);

                    if (!EDITABLE_SETTINGS.has(key)) {
                        return Message.reply(
                            `\`\`\`Unknown or non-editable option: ${key}\n` +
                            `Run ${syncConfig.commandPrefix}options with no arguments to list them.\`\`\``
                        );
                    }

                    if (args.length === 1) {
                        return Message.reply(
                            `\`\`\`${key} = ${JSON.stringify(syncConfig[key])}\n` +
                            `Use: ${syncConfig.commandPrefix}option ${key} <value>\`\`\``
                        );
                    }

                    const result = applySetting(key, raw);
                    if (!result.ok) {
                        return Message.reply(`\`\`\`${result.error}\`\`\``);
                    }

                    if (key === `monitorIntervalSeconds` && monitorTimer) {
                        startMonitorLoop();
                    }

                    const note = RESTART_REQUIRED.has(key) ? `\nRestart the bot for this to take effect.` : ``;
                    return Message.reply(`\`\`\`Set ${key} = ${JSON.stringify(result.value)}${note}\`\`\``);
                }

                if (cmd === `change-port`) {
                    if (!canSend(`cfgKey:chatSyncWebPort`)) {
                        return Message.reply(`\`\`\`This mod version does not support configuring port.\`\`\``)
                    }

                    if (args.length !== 1) {
                        return Message.reply(`\`\`\`Usage: ${syncConfig.commandPrefix}change-port <port>\nCurrent: ${syncConfig.websocketPort}\`\`\``);
                    }

                    const n = Number(args[0]);
                    if (!Number.isInteger(n) || n < 1 || n > 65535) {
                        return Message.reply(`\`\`\`Port must be an integer 1–65535.\`\`\``);
                    }

                    if (n === Number(syncConfig.websocketPort)) {
                        return Message.reply(`\`\`\`Already on port ${n}.\`\`\``);
                    }

                    if (!socketIsOpen()) {
                        return Message.reply(`\`\`\`Minecraft server not connected — cannot deliver the new port.\`\`\``);
                    }

                    if (!(await isPortFree(n))) {
                        return Message.reply(`\`\`\`This port is already taken. Try a different one, or stop the process using the port.\`\`\``);
                    }

                    const payload = JSON.stringify({ type: `config`, key: `chatSyncWebPort`, value: n });
                    let sent = false;
                    for (const client of wss.clients) {
                        if (client.readyState === WebSocket.OPEN) {
                            client.send(payload);
                            sent = true;
                        }
                    }
                    if (!sent) {
                        return Message.reply(`\`\`\`Minecraft server not connected.\`\`\``);
                    }

                    syncConfig.websocketPort = String(n);
                    saveSyncConfig();

                    await new Promise(r => setTimeout(r, 1000));
                    stopWebSocketServer();

                    try {
                        startWebSocketServer(n);
                    } catch (err) {
                        console.error(`[WebSocket] Failed to restart on ${n}:`, err);
                        return Message.reply(`\`\`\`WebSocket server failed to bind ${n}: ${err.message}\`\`\``);
                    }

                    return Message.reply(`\`\`\`Port changed to ${n}\nMod notified, bot config saved, WebSocket server restarted.\nThe mod will reconnect within ~30s.\`\`\``);
                }

                if (cmd === `status`) {
                    const connected = isConnected();
                    const open = socketIsOpen();

                    const modLine = connected
                    ? (v01
                        ? `v0.1 fallback`
                        : `v${modInfo.modVersion} (Minecraft ${modInfo.mcVersion})`)
                    : `Offline${modInfo.modVersion ? ` (last: v${modInfo.modVersion})` : ``}`;

                    const channel = syncConfig.chatSyncChannel
                        ? `<#${syncConfig.chatSyncChannel}>`
                        : `(not set)`;

                    const webhooks = (syncConfig.chatWebhookUrl ? `chat ` : ``) +
                                    (syncConfig.serverWebhookUrl ? `server` : ``) || `(none)`;

                    const lines = [
                        `[ Connection ]`,
                        `  Mod: ${connected ? `connected` : `disconnected`} — ${modLine}`,
                        `  Socket: ${open ? `open` : `closed`}`,
                        `  Features agreed: ${agreed.size} / ${capabilities.length}` +
                            (modUnknownFeatures.length ? ` (+${modUnknownFeatures.length} mod-only)` : ``),
                        ``,
                        `[ Sync ]`,
                        `  Enabled: ${syncConfig.syncEnabled}`,
                        `  Channel: ${channel}`,
                        ``,
                        `[ Config ]`,
                        `  WS port: ${syncConfig.websocketPort}`,
                        `  Prefix: ${syncConfig.commandPrefix}`,
                        `  Skin mode: ${syncConfig.skinCacheMode}` +
                            (syncConfig.skinCacheMode === `local`
                                ? ` (${syncConfig.skinPublicBaseUrl || `no public URL`})`
                                : ``),
                        `  Skin cache: ${skinCache.size} / ${syncConfig.maxSkinCache}` +
                            (syncConfig.skinCacheExpiryTimeoutMinutes
                                ? ` (TTL ${syncConfig.skinCacheExpiryTimeoutMinutes}m)`
                                : ``),
                    ];
                    return Message.reply(`\`\`\`${lines.join(`\n`)}\`\`\``)
                }

                if (cmd === `help`) {
                    const lines = [`"${syncConfig.commandPrefix}setup" — Choose the channel to sync with Minecraft`];
                    if (canSend(`config:configQuery`) || canSend(`config:configWrite`)) {
                        lines.push(`"${syncConfig.commandPrefix}mod-options" — View or change configs for the connected mod`);
                    }
                    if (canSend(`cfgKey:chatSyncWebPort`)) {
                        lines.push(`"${syncConfig.commandPrefix}change-port" — Change the port used by the chat sync`);
                    }
                    lines.push(
                        `"${syncConfig.commandPrefix}setup — Set the chat sync channel`,
                        `"${syncConfig.commandPrefix}status — View the connection status`,
                        `"${syncConfig.commandPrefix}options" — View or change options for this program`,
                        `"${syncConfig.commandPrefix}toggle" — Toggles the chat sync on or off`,
                        `"${syncConfig.commandPrefix}help" — Displays this message`,
                        `"${syncConfig.commandPrefix}cap" — Show what the connected mod supports`,
                        `"${syncConfig.commandPrefix}cmdlock" — Lock certain commands to prevent changes`,
                        `"${syncConfig.commandPrefix}reconnect" — Close WebSocket connection to let mod reconnect`,
                        `"${syncConfig.commandPrefix}skin <username>" — Show a cached player's skin from the cache`,
                        `"${syncConfig.commandPrefix}monitor — Set up a monitor of a server address`,
                        `"${syncConfig.commandPrefix}cache — Options for caching`,
                        `\`\`\``  
                    );
                    return Message.reply(`\`\`\`[ Help ]\n\n` + lines.join(`\n`));
                }



                // server ping stuf



                if (cmd === `monitor`) {
                    const sub = args[0]?.toLowerCase();

                    if (sub === `start`) {
                        if (!syncConfig.monitorAddress) {
                            return Message.reply(`\`\`\`Set a server address first: ${syncConfig.commandPrefix}monitor set <host[:port]>\`\`\``);
                        }

                        if (syncConfig.monitorChannelId && syncConfig.monitorMessageId) {
                            await monitorTick();
                            return Message.reply(`\`\`\`Monitor already running.\`\`\``);
                        }

                        const status = await pingServer(syncConfig.monitorAddress, syncConfig.monitorPort);
                        const embed = buildStatusEmbed(status, syncConfig.monitorAddress, syncConfig.monitorDisplayName);
                        const sentMsg = await Message.channel.send({ embeds: [embed] });

                        syncConfig.monitorChannelId = Message.channel.id;
                        syncConfig.monitorMessageId = sentMsg.id;
                        saveSyncConfig();

                        return startMonitorLoop();
                    }

                    if (sub === `stop`) {
                        if (monitorTimer) { clearInterval(monitorTimer); monitorTimer = null; }
                        const had = !!syncConfig.monitorChannelId;
                        syncConfig.monitorChannelId = ``;
                        syncConfig.monitorMessageId = ``;
                        saveSyncConfig();
                        return Message.reply(had ? `\`\`\`Monitor stopped.\`\`\`` : `\`\`\`No monitor running.\`\`\``);
                    }

                    if (sub === `set`) {
                        const raw = args.slice(1).join(` `);
                        if (!raw) return Message.reply(`\`\`\`Usage: ${syncConfig.commandPrefix}monitor set <host[:port]>\`\`\``);
                        let host = raw, port = syncConfig.monitorPort;
                        const m = raw.match(/^(.+):(\d+)$/);
                        if (m) { host = m[1]; port = m[2]; }
                        syncConfig.monitorAddress = host;
                        syncConfig.monitorPort = String(port);
                        saveSyncConfig();
                        return Message.reply(`\`\`\`Monitor address set to ${host}:${port}.\`\`\``);
                    }

                    return Message.reply(`\`\`\`Usage:\n${syncConfig.commandPrefix}monitor set <host[:port]>\n${syncConfig.commandPrefix}monitor start\n${syncConfig.commandPrefix}monitor stop\`\`\``);
                }

                else {
                    const lines = [`"${syncConfig.commandPrefix}setup" — Choose the channel to sync with Minecraft`];
                    if (canSend(`config:configQuery`) || canSend(`config:configWrite`)) {
                        lines.push(`"${syncConfig.commandPrefix}mod-options" — View or change configs for the connected mod`);
                    }
                    if (canSend(`cfgKey:chatSyncWebPort`)) {
                        lines.push(`"${syncConfig.commandPrefix}change-port" — Change the port used by the chat sync`);
                    }
                    lines.push(
                        `"${syncConfig.commandPrefix}setup — Set the chat sync channel`,
                        `"${syncConfig.commandPrefix}status — View the connection status`,
                        `"${syncConfig.commandPrefix}options" — View or change options for this program`,
                        `"${syncConfig.commandPrefix}toggle" — Toggles the chat sync on or off`,
                        `"${syncConfig.commandPrefix}help" — Displays this message`,
                        `"${syncConfig.commandPrefix}cap" — Show what the connected mod supports`,
                        `"${syncConfig.commandPrefix}cmdlock" — Lock certain commands to prevent changes`,
                        `"${syncConfig.commandPrefix}reconnect" — Close WebSocket connection to let mod reconnect`,
                        `"${syncConfig.commandPrefix}skin <username>" — Show a cached player's skin from the cache`,
                        `"${syncConfig.commandPrefix}monitor — Set up a monitor of a server address`,
                        `"${syncConfig.commandPrefix}cache — Options for caching`,
                        `\`\`\``  
                    );
                    return Message.reply(`\`\`\`[ Invalid command ]\n\n` + lines.join(`\n`));
                }
            }

            else {
                if (!syncConfig.syncEnabled) return;
                if (!syncConfig.chatSyncChannel || Message.channel.id !== syncConfig.chatSyncChannel) return;

                if (!socketIsOpen()) {
                    return Message.reply(`\`\`\`Your message could not be delivered because the Minecraft server is disconnected. Please try again later or notify the server administrator of the problem.\`\`\``);
                }

                if (!isConnected()) {
                    return Message.reply(`\`\`\`Your message could not be delivered because the connection to the Minecraft server is initializing. Please try again after a few seconds.\`\`\``);
                }

                if (!canSend(`core:discord_chat`)) {
                    return Message.reply(`\`\`\`Your message could not be delivered because there was an unexpected error. Please notify the server administrator.\`\`\``)
                }

                let displayName = Message.member ? Message.member.displayName : Message.author.username;
                if (displayName.length > 16) displayName = displayName.slice(0, 13) + `...`;

                let messageText = Message.content;

                if (Message.attachments.size > 0 ) {
                    if (messageText) {
                        messageText += ` [Sent: ${Message.attachments.first().name}]`;
                    }

                    else {
                        messageText = `[Sent: ${Message.attachments.first().name}]`;
                    }
                }

                const payload = JSON.stringify({
                    type: `discord_chat`,
                    username: displayName,
                    message: messageText
                });

                wss.clients.forEach((client) => {
                    if (client.readyState === WebSocket.OPEN) {
                        client.send(payload);
                    }
                });
            }
        }
    );

readConfigs();

let wss = null

const net = require(`net`);

function isPortFree(port, host = `0.0.0.0`) {
    return new Promise((resolve) => {
        const srv = net.createServer();
        srv.once(`error`, () => resolve(false));
        srv.once(`listening`, () => {
            srv.close(() => resolve(true));
        });
        srv.listen(port, host);
    });
}

function startWebSocketServer(port) {
    if (wss) {
        try {wss.close();} catch {}
        wss = null;
    }
    wss = new WebSocket.Server({port: Number(port)});

    wss.on(`connection`, (ws) => {
        console.log(`[WebSocket] WebSocket connected`)

        negotiated = false;
        v01 = false;
        agreed = new Set();
        modInfo = { modVersion: null, mcVersion: null, schema: null };
        modUnknownFeatures = [];

            ws.send(JSON.stringify({
                type: `cap`,
                schema: 1,
                features: capabilities,
            }));

            const capSyncTimer = setTimeout(() => {
                if (negotiated) return;
                v01 = true;
                agreed = new Set(core_capabilities);
                modInfo = {modVersion: `0.1.x`, mcVersion: `unknown`, schema: null};
                console.log(`[WebSocket] Mod capabilities not recieved in time. Falling back to core (v0.1) features)`)
            }, 4000);
        
            ws.on(`message`, async (data) => {
            try {
                const payload = JSON.parse(data);

                if (!syncConfig.syncEnabled) return;
                
                if (payload.type === `cap`) {
                    clearTimeout(capSyncTimer);
                    v01 = false;
                    negotiated = true;

                    const modFeatures = payload.features || [];
                    agreed = new Set(capabilities.filter(f => modFeatures.includes(f)));
                    for (const feature of modFeatures) {
                        if (feature.startsWith(`cfgKey:`)) agreed.add(feature);
                    }
                    modUnknownFeatures = modFeatures.filter(f => !capabilities.includes(f) && !f.startsWith(`cfgKey:`));

                    modInfo = {
                        modVersion: payload.modVersion ?? `unknown`,
                        mcVersion: payload.mcVersion ?? `unknown`,
                        schema: payload.schema ?? null
                    };

                    console.log(`[WebSocket] Mod ${modInfo.modVersion}. Agreed ${agreed.size}/${capabilities.length} features.`);

                    ws._wasNegotiated = true;
                    await postModStatus(true, modInfo);

                    return;
                }
                if (payload.type === `config_sync`) {
                    for (const [key, value] of Object.entries(payload)) {
                        if (key !== `type`) {
                            syncConfig[key] = value;
                        }
                    }
                    
                    console.log(`[WebSocket] Config recieved from Minecraft.`);
                    
                    if (global.resolveConfigPromise) {
                        global.resolveConfigPromise();
                        global.resolveConfigPromise = null;
                    }
                    return;
                }

                if (!syncConfig.chatSyncChannel) return;
                const channel = client.channels.cache.get(syncConfig.chatSyncChannel);
                if (!channel) return;

                console.log(`[WebSocket] Recieved from Minecraft: {Type: ${payload.type} Username:${payload.username} Message:${payload.message}}`);

                if (payload.type === `chat`) {
                    if (!syncConfig.chatWebhookUrl) return;

                    const avatarUrl = await getDiscordCachedSkin(payload.username, payload.uuid);
                    const body = {
                        username: payload.username,
                        content: `${payload.message}`
                    };
                    if (avatarUrl) body.avatar_url = avatarUrl;

                    await fetch(syncConfig.chatWebhookUrl, {
                        method: `POST`,
                        headers: { 'Content-Type': `application/json` },
                        body: JSON.stringify(body)
                    }).catch(() => {});
                }
                
                else if (payload.type === `join` || payload.type === `leave`) {
                    if (!syncConfig.serverWebhookUrl) return; 

                    await fetch(syncConfig.serverWebhookUrl, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            username: `Server message`,
                            content: `${payload.username} ${payload.message}`
                        })
                    });
                }

                else if (payload.type === `death`) {
                    if (!syncConfig.serverWebhookUrl) return; 

                    await fetch(syncConfig.serverWebhookUrl, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            username: `Server message`,
                            content: `${payload.message}`
                        })
                    });
                }

                else if (payload.type === `advancement`) {
                    if (!syncConfig.serverWebhookUrl) return; 

                    await fetch(syncConfig.serverWebhookUrl, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            username: `Server message`,
                            content: `${payload.username} ${payload.message}`
                        })
                    });
                }

                else {
                    console.log(`[Error] Unknown message type: ${payload.type}`);
                }

            } catch (err) {
                console.error(`[Error] Failed to process message:`, err);
            }
        
        });
        
        ws.on(`close`, () => {
            clearTimeout(capSyncTimer);
            const wasNegotiated = ws._wasNegotiated === true;
            ws._wasNegotiated = false;

            negotiated = false;
            v01 = false;
            agreed = new Set();
            modInfo = { modVersion: null, mcVersion: null, schema: null };
            console.log(`[WebSocket] WebSocket disconnected`);

            if (wasNegotiated) {
                postModStatus(false);
            }
        });
    });

    wss.on(`error`, (err) => {
        console.log(`[Error] WebSocket error`, err)
    });

    console.log(`[WebSocket] Server started on port ${port}`);
}

function stopWebSocketServer() {
    if (!wss) return;
    for (const client of wss.clients) {
        try {client.terminate();} catch {};
    }
}

function socketIsOpen() {
    return !!wss && [...wss.clients].some(c => c.readyState === WebSocket.OPEN);
}

if (syncConfig.skinServerPort) {
    const skinServer = http.createServer((req, res) => {
        console.log(`[SkinServer] ${req.method} ${req.url} from ${req.socket.remoteAddress}`);
        const url = new URL(req.url, `http://localhost`);
        if (req.method !== `GET` || !url.pathname.startsWith(`/skins/`)) {
            return res.writeHead(404).end();
        }
        const name = path.basename(decodeURIComponent(url.pathname.slice(`/skins/`.length)));
        if (!/^[A-Za-z0-9_.-]+\.png$/.test(name)) return res.writeHead(400).end();
        const dir = skinDir();
        const file = path.join(dir, name);
        const rel = path.relative(dir, file);
        if (rel.startsWith(`..`) || path.isAbsolute(rel)) return res.writeHead(400).end();
        try {
            const buf = fs.readFileSync(file);
            res.writeHead(200, { 'Content-Type': `image/png`, 'Cache-Control': `public, max-age=86400` });
            return res.end(buf);
        } catch {
            return res.writeHead(404).end();
        }
    });
    skinServer.listen(Number(syncConfig.skinServerPort), `0.0.0.0`, () => {
        console.log(`[SkinServer] Listening on 0.0.0.0:${syncConfig.skinServerPort}`);
    });
}



// server ping stuff




async function pingServer(host, port = 25565) {
    try {
        const { ping } = await pingModule;
        const result = await ping(host, { port: Number(port), timeout: 5000 });
        return result;
    } catch (err) {
        console.error(`[Monitor] ping failed:`, err.message);
        return { online: false };
    }
}

function formatMotd(motd) {
    if (!motd) return `No MOTD available`;
    return String(motd).replace(/§./g, ``);
}

function buildStatusEmbed(status, serverAddress, serverDispName) {
    const timeNow = Math.floor(Date.now() / 1000)
    if (!status.online) {
        return new EmbedBuilder()
        .setTitle(`Address: ${serverAddress}`)
        .setColor(0xff0000)
        .setDescription(`Server is unreachable`)
    }

    const motdFormatted = formatMotd(status.motd)
    let playerListText = `-# Unavailable`

    if (status.players.sample && status.players.sample.length > 0) {
        playerListText = status.players.sample.map(p => p.name).join(`, `);
    }

    return new EmbedBuilder()
    .setTitle(`${serverDispName || `Server`} status`)
    .setColor(0x0060ff)
        .setDescription(`**MOTD:**\n${motdFormatted}`)
        .addFields(
            { name: 'Players', value: `${status.players.online}/${status.players.max}`, inline: true },
            { name: 'Version', value: status.version.name, inline: true },
            { name: 'Player List', value: playerListText },
            { name: `Last updated`, value: `<t:${timeNow}:R>`, inline: true}
        )
}

let monitorTimer = null;

async function monitorTick() {
    try {
        if (!syncConfig.monitorAddress || !syncConfig.monitorChannelId || !syncConfig.monitorMessageId) {
            return;
        }

        const channel = await client.channels.fetch(syncConfig.monitorChannelId).catch(() => null);
        if (!channel) {
            console.warn(`[Monitor] Channel ${syncConfig.monitorChannelId} not found; stopping.`);
            syncConfig.monitorChannelId = ``;
            syncConfig.monitorMessageId = ``;
            saveSyncConfig();
            return;
        }

        const msg = await channel.messages.fetch(syncConfig.monitorMessageId).catch(() => null);
        if (!msg) {
            console.warn(`[Monitor] Message ${syncConfig.monitorMessageId} not found; stopping.`);
            syncConfig.monitorMessageId = ``;
            saveSyncConfig();
            return;
        }

        const status = await pingServer(syncConfig.monitorAddress, syncConfig.monitorPort);
        const embed = buildStatusEmbed(status, syncConfig.monitorAddress, syncConfig.monitorDisplayName);
        await msg.edit({ embeds: [embed] });

    } catch (err) {
        console.error(`[Monitor] tick failed:`, err.message);
    }
}

function startMonitorLoop() {
    if (monitorTimer) clearInterval(monitorTimer);
    const seconds = Math.max(5, Number(syncConfig.monitorIntervalSeconds) || 30);
    monitorTimer = setInterval(monitorTick, seconds * 1000);
    monitorTimer.unref?.();
}



// error catch stuf



process.on(`unhandledRejection`, (reason, promise) => {
    console.error(`[ERROR] Unhandled rejection at ${promise}. Reason: ${reason}`);
});

process.on(`uncaughtException`, (err) => {
    console.error(`[ERROR] Uncaught exception: ${err}`);
});

startWebSocketServer(syncConfig.websocketPort);

client.login(process.env.DISCORD_TOKEN);