import { useHyperDBAuthState } from './hyperDBAuth.js'
import {
    Browsers,
    DisconnectReason,
    makeCacheableSignalKeyStore,
    fetchLatestBaileysVersion,
    fetchLatestWaWebVersion
} from '@whiskeysockets/baileys'

import { EventEmitter } from 'events'
import makeWASocket from '@whiskeysockets/baileys'
import { GroupCache, registerGroupCache } from './groupCache.js'
import { createPinFlow, isPaired } from './pairing.js'
import qrTerminal from 'qrcode-terminal'
import { Boom } from '@hapi/boom'
import { randomBytes } from 'crypto'
import fs from 'fs/promises'
import qrCode from 'qrcode'
import pino from 'pino'

EventEmitter.defaultMaxListeners = Math.max(EventEmitter.defaultMaxListeners, 25)

const resolveWaVersion = async () => {
    try {
        const r = await fetchLatestWaWebVersion()
        if (Array.isArray(r?.version) && r.version.length === 3) return r.version
    } catch {}
    const r = await fetchLatestBaileysVersion()
    return r.version
}
const version = await resolveWaVersion()

const CONNECTION = {
    version: version,
    emitOwnEvents: true,
    fireInitQueries: false,
    syncFullHistory: false,
    connectTimeoutMs: 60000,
    retryRequestDelayMs: 5000,
    keepAliveIntervalMs: 30000,
    markOnlineOnConnect: !!global.config?.alwaysOnline,
    generateHighQualityLinkPreview: true,
    logger: pino({ level: 'silent' }),
    browser: Browsers.ubuntu('Chrome'),
    patchMessageBeforeSending: (message) => {
        const UintArray = (numero) => Uint8Array.from(randomBytes(numero))
        message.messageContextInfo ||= {}
        const info = message.messageContextInfo
        info.messageSecret ||= UintArray(32)
        info.threadId ||= null
        return message
    },
    transactionOpts: {
        maxCommitRetries: 5,
        delayBetweenTriesMs: 5000
    },
    appStateMacVerification: {
        patch: true,
        snapshot: true
    }
}

async function saveMessageToHistory(sock, rawMsg) {
    if (!global.config?.saveHistory || !rawMsg?.key?.remoteJid || !rawMsg?.key?.id || !rawMsg?.message || !global.db) return
    const chatJid = rawMsg.key.remoteJid
    const msgId = rawMsg.key.id
    const botNum = sock.user?.id?.split(':')[0]
    const senderId = rawMsg.key.participant || (rawMsg.key.fromMe ? (botNum + '@s.whatsapp.net') : chatJid)
    const altId = rawMsg.key.participantAlt

    try {
        const chatIndex = await global.db.open('@history/' + chatJid)
        chatIndex[msgId] = senderId
        if (altId) chatIndex[msgId + '_alt'] = altId

        const userHist = await global.db.open('@history/' + chatJid + '/' + senderId)
        userHist.data ||= []

        const idx = userHist.data.findIndex(m => m.key?.id === msgId)
        if (idx !== -1) {
            userHist.data[idx] = rawMsg
        } else {
            userHist.data.push(rawMsg)
            if (userHist.data.length > 500) {
                const old = userHist.data.shift()
                if (old?.key?.id) {
                    delete chatIndex[old.key.id]
                    delete chatIndex[old.key.id + '_alt']
                }
            }
        }

        if (altId && altId !== senderId) {
            const altHist = await global.db.open('@history/' + chatJid + '/' + altId)
            altHist.data ||= []
            const aIdx = altHist.data.findIndex(m => m.key?.id === msgId)
            if (aIdx !== -1) {
                altHist.data[aIdx] = rawMsg
            } else {
                altHist.data.push(rawMsg)
                if (altHist.data.length > 500) altHist.data.shift()
            }
        }
    } catch {}
}

async function StartBot(object) {
    object.connectOptions = {
        ...CONNECTION,
        ...(object.connectOptions || {})
    }

    if (!object.folderPath) object.folderPath = './storage/creds'
    if (!object.connectType) object.connectType = 'qr-code'
    await fs.mkdir(object.folderPath, { recursive: true })

    let { state, saveCreds } = await useHyperDBAuthState(object.sessionName || 'main')
    const keyStore = makeCacheableSignalKeyStore(
        state.keys,
        pino({ level: 'fatal' }).child({ level: 'fatal' })
    )

    const groupCache = new GroupCache()

    const sockConfig = {
        ...object.connectOptions,
        markOnlineOnConnect: Boolean(global.config?.alwaysOnline),
        cachedGroupMetadata: async (jid) => groupCache.peekFresh(jid)
    }

    sockConfig.auth = {
        creds: state.creds,
        keys: keyStore
    }

    if (object.connectType === 'qr-code') {
        sockConfig.browser = Browsers.macOS('Desktop')
    }

    if (String(global.config?.platform || '').toLowerCase() === 'android') {
        sockConfig.browser = ['Android', 'Chrome', '14.0.0']
    }

    const sock = makeWASocket(sockConfig)
    if (typeof sock.setMaxListeners === 'function') sock.setMaxListeners(25)
    if (sock.ev && typeof sock.ev.setMaxListeners === 'function') sock.ev.setMaxListeners(25)

    registerGroupCache(sock, groupCache)

    const rawGroupMetadata = sock.groupMetadata
    if (typeof rawGroupMetadata === 'function') {
        sock.groupMetadata = async (jid) => {
            const res = await rawGroupMetadata(jid)
            if (res?.participants?.length) groupCache.set(jid, res)
            return res
        }
    }

    const refreshTimers = new Map()
    const invalidateGroup = (jid) => {
        if (!jid || !jid.endsWith('@g.us')) return
        groupCache.delete(jid)
        clearTimeout(refreshTimers.get(jid))
        refreshTimers.set(jid, setTimeout(() => {
            refreshTimers.delete(jid)
            groupCache.load(jid, async () => {
                const res = await sock.groupMetadata(jid)
                if (res?.participants?.length) groupCache.set(jid, res)
                return res
            }).catch(() => {})
        }, 1000))
    }
    sock.ev.on('group-participants.update', (ev) => invalidateGroup(ev?.id))
    sock.ev.on('groups.update', (updates) => {
        for (const u of updates || []) invalidateGroup(u?.id)
    })

    sock.ev.on('creds.update', saveCreds)

    const pairingPhone = String(object.phoneNumber || '').replace(/\D/g, '')
    const pinFlow = (object.connectType === 'pin-code' && pairingPhone && !isPaired(state.creds))
        ? createPinFlow({
            sock,
            creds: state.creds,
            phone: pairingPhone,
            customCode: object.customCode,
            emit: ({ pin, formatted, reused }) => object.events.emit('connection', {
                type: 'pairing',
                event: 'pin-code',
                data: { pairingCode: pin, formattedCode: formatted, reused }
            })
        })
        : null

    if (pinFlow && typeof sock.ws?.on === 'function') {
        sock.ws.on('CB:notification,,link_code_companion_reg', () => {
            console.log('[pairing] El teléfono aceptó el código, completando la vinculación...')
        })
    }

    sock.ev.on('messaging-history.set', async ({ messages }) => {
        if (Array.isArray(messages)) {
            for (const msg of messages) {
                await saveMessageToHistory(sock, msg)
            }
        }
    })

    sock.ev.on('messages.upsert', async (m) => {
        if (Array.isArray(m?.messages)) {
            for (const rawMsg of m.messages) {
                await saveMessageToHistory(sock, rawMsg)
            }
        }
        object.events.emit('messages', m)
    })

    sock.ev.on('call', async (call) => {
        object.events.emit('call', call)
    })

    let settled = false
    const safeResolve = (value) => {
        if (settled) return
        settled = true
        for (const t of refreshTimers.values()) clearTimeout(t)
        refreshTimers.clear()
        object.resolve?.(value)
    }

    const cleanupSocket = () => {
        try { sock.ev?.removeAllListeners() } catch {}
        try { sock.end(undefined) } catch {}
    }

    sock.ev.on('connection.update', async (update) => {
        const { lastDisconnect, connection, qr } = update

        if (update.isNewLogin && pinFlow) {
            console.log('[pairing] Dispositivo vinculado. Reiniciando la conexión para terminar...')
        }

        if (connection === 'close' || connection === 'open') pinFlow?.dispose()

        if (connection === 'close') {
            const reason = new Boom(lastDisconnect?.error)?.output?.statusCode || 'error'
            cleanupSocket()

            if (reason === DisconnectReason.connectionReplaced || reason === 440) {
                object.events.emit('connection', { type: 'replaced', reasonCode: reason })
                await new Promise((r) => setTimeout(r, 8000))
                return safeResolve(null)
            }

            if ([
                DisconnectReason.restartRequired,
                DisconnectReason.connectionLost,
                DisconnectReason.connectionClosed,
                DisconnectReason.unavailableService,
                DisconnectReason.timedOut,
                503
            ].includes(reason)) {
                object.events.emit('connection', { type: 'restart', reasonCode: reason })
                await new Promise((r) => setTimeout(r, reason === 503 ? 6000 : 2500))
                return safeResolve(null)
            }

            if ([
                DisconnectReason.loggedOut,
                DisconnectReason.badSession,
                DisconnectReason.multideviceMismatch,
                DisconnectReason.forbidden
            ].includes(reason)) {
                object.events.emit('connection', { type: 'closed', reasonCode: reason })
                const exists = await fs.access(object.folderPath).then(() => true).catch(() => false)
                if (exists) await fs.rm(object.folderPath, { recursive: true, force: true })
                return safeResolve(null)
            }

            object.events.emit('connection', {
                type: 'error',
                reasonCode: reason,
                ...(lastDisconnect || {})
            })
            return safeResolve(null)
        }

        if (connection === 'open') {
            const presence = global.config?.alwaysOnline ? 'available' : 'unavailable'
            await sock.sendPresenceUpdate(presence).catch(() => {})

            const rawLid = sock.user?.lid || ''
            const rawId = sock.user?.id || ''
            const data = {
                ...sock.user,
                lid: rawLid ? (rawLid.includes(':') ? rawLid.split(':')[0] + '@lid' : rawLid) : (rawId ? rawId.split(':')[0] + '@s.whatsapp.net' : ''),
                id: rawId ? rawId.split(':')[0] + '@s.whatsapp.net' : ''
            }
            object.events.emit('connection', {
                type: 'open',
                data
            })

            return safeResolve(sock)
        }

        if (qr && pinFlow) {
            void pinFlow.start()
        } else if (qr) {
            const data = {
                rawQrCode: qr,
                qrCodeImage: await qrCode.toDataURL(qr),
                qrCodeText: await new Promise((resolve) =>
                    qrTerminal.generate(qr, { small: true }, (qrCode) => resolve(qrCode))
                )
            }
            object.events.emit('connection', {
                type: 'pairing',
                event: 'qr-code',
                data
            })
        }
    })
}

export class MakeClient {
    constructor(connection) {
        this.events = new EventEmitter()
        this.events.setMaxListeners(25)
        this.connection = {
            ...CONNECTION,
            ...connection
        }
        this.sock = null
        this._starting = false
    }

    async start(options) {
        if (this._starting) return this.sock
        this._starting = true
        try {
            if (this.sock) await this.stop()
            this.sock = await new Promise((resolve) => {
                StartBot({
                    connectOptions: this.connection,
                    ...options,
                    events: this.events,
                    resolve
                })
            })
            return this.sock
        } finally {
            this._starting = false
        }
    }

    async stop() {
        if (!this.sock) return
        try { this.sock.ev?.removeAllListeners() } catch {}
        try { this.sock.end(undefined) } catch {}
        this.sock = null
    }

    async restart(options = {}) {
        await this.stop()
        await new Promise(resolve => setTimeout(resolve, 2500))
        return await this.start({
            connectType: 'qr-code',
            ...options
        })
    }

    async logged() {
        if (!this.sock) return
        try { await this.sock.logout() } catch {}
        await this.stop()
        return true
    }
}
