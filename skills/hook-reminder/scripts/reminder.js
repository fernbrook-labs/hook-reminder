#!/usr/bin/env node
/**
 * hook-reminder：作業が終わるまで、Claude Code のステータスライン（入力欄の下の行）にリマインドを出すスクリプト。
 *
 * 仕組み
 *   リマインドの一覧は ~/.claude/hook-reminder/reminders.json にまとめる。
 *   ~/.claude/settings.json の statusLine からこのスクリプトを呼び（statusline）、一覧から 1 件 1 行で、名前・期限・内容を色つきで出す。
 *   取り返しのつかない注意（--caution）は本文と別に持ち、名前と期限のすぐ後ろに【注意】として赤地に白で出す
 *   （本文の長さや端末の幅に関係なく見えるように）。幅に収まらない本文は、かっこ書きの途中では切らない。
 *   リマインドを足すとステータスラインを置き、1 件も無くなると外す。リマインドの中身は設定に書かず、毎回一覧から作る。
 *   足す・直す・外す（add・update・done）は、Claude Code の中から動かしたときだけ受け付ける。
 *   Claude Code は自分が動かすコマンドに CLAUDECODE=1 を付けるので、それが無ければ断る
 *   （Antigravity などほかのツールから動かすと、そのツールではなく Claude Code の設定が書き換わってしまうため）。
 *
 * 経緯
 *   2026-12-04：Claude Code・Codex・Antigravity の返答のたびに出すスキルとして作った。
 *   2026-12-17：Claude Code 専用にした。返答の下の文は目立たず読み飛ばしてしまうので、ステータスラインに色つきで出すようにした。
 *               本文の後ろに書いた注意が幅で切れて見えなかったり、「（本番では動か…」と逆の意味に読めたりしたので、注意を別の欄にした。
 *   2026-12-24：2 件以上のとき、外し方の行に「名前のリマインド、完了した」と文字どおり出ていたので、実際の名前を例に出すようにした。
 *
 * 使い方は `node reminder.js help`。
 * 環境変数 HOOK_REMINDER_HOME を指定すると、ホームフォルダーの代わりにそこを使う（試験用）。
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const MS_PER_DAY = 24 * 60 * 60 * 1000;
// 期限まで、この日数以内なら赤で出す
const NEAR_DAYS = 3;
// ステータスラインに出す件数（1 件 1 行。多いと場所をとるので、残りは「ほか N 件」にする）
const MAX_SHOWN = 3;
// 端末の幅が分からないときの幅（Claude Code は、ステータスラインのコマンドに端末の幅を COLUMNS で渡す）
const DEFAULT_COLUMNS = 100;
// 注意の頭に付ける印と、長いと知らせる字数（注意が長いと、本文の見える幅が無くなるため）
const CAUTION_LABEL = '【注意】';
const CAUTION_MAX_CHARS = 20;

// 文字の色（ANSI）。名前と期限は太字で期限に応じた色、注意は赤地に白、内容と外し方は細い黄色
const YELLOW = '\x1b[1;33m';
const RED = '\x1b[1;31m';
const WHITE_ON_RED = '\x1b[1;97;41m';
const PLAIN_YELLOW = '\x1b[33m';
const RESET = '\x1b[0m';

const HELP = `使い方:
  node reminder.js add --title <名前> (--message <本文> | --message-file <ファイル>)
                       [--caution <取り返しのつかない注意>] [--deadline YYYY-MM-DD] [--id <英数字とハイフン>]
  node reminder.js update --id <id> [--title <名前>] [--message <本文> | --message-file <ファイル>]
                       [--caution <注意> | --caution none] [--deadline YYYY-MM-DD | --deadline none]
  node reminder.js done --id <id>
  node reminder.js list
  node reminder.js statusline

  add         リマインドを足す。ステータスラインが無ければ ~/.claude/settings.json の statusLine に置く。
  update      名前・本文・注意・期限を直す。
  --caution   取り返しのつかない注意（例：「下見は作り直さない」）。ステータスラインで名前と期限のすぐ後ろに【注意】として出る。
  done        リマインドを外す。1 件も無くなれば、ステータスラインも外す。
  list        リマインドの一覧と、ステータスラインに出る文を出す。
  statusline  ステータスラインから呼ばれる。色つきの行（1 件 1 行と、外し方の行）を標準出力に出す。

add・update・done は、Claude Code の中から動かしたとき（環境変数 CLAUDECODE=1 があるとき）だけ動く。
環境変数 HOOK_REMINDER_HOME を指定すると、ホームフォルダーの代わりにそこを使う（試験用）。`;

// ---------------------------------------------------------------------------
// 場所

function claudeDir() {
    return path.join(process.env.HOOK_REMINDER_HOME || os.homedir(), '.claude');
}

function dataFile() {
    return path.join(claudeDir(), 'hook-reminder', 'reminders.json');
}

function settingsFile() {
    return path.join(claudeDir(), 'settings.json');
}

/**
 * ステータスラインに書くコマンド。Claude Code は Windows でもコマンドを bash（Git Bash）で動かすので、
 * / 区切りの絶対パスにし、空白があるときだけ "" で囲む
 */
function statusLineCommand() {
    const script = __filename.replace(/\\/g, '/');
    return `node ${/\s/.test(script) ? `"${script}"` : script} statusline`;
}

/** このスクリプトのステータスラインか（スクリプトの場所が変わっても見つけられるよう、末尾の形で見る） */
function isOurStatusLine(statusLine) {
    return !!statusLine && typeof statusLine.command === 'string'
        && /reminder\.js"?\s+statusline(\s|$)/.test(statusLine.command);
}

/** 前の版が Stop フックに置いたコマンドか（「… reminder.js hook」「… reminder.js hook --host claude」） */
function isOldStopHook(command) {
    return typeof command === 'string' && /reminder\.js"?\s+hook(\s|$)/.test(command);
}

// ---------------------------------------------------------------------------
// ファイルの読み書き

function readJsonFile(file) {
    if (!fs.existsSync(file)) return { exists: false, data: null, text: null };
    const text = fs.readFileSync(file, 'utf8');
    const body = text.replace(/^﻿/, '');
    if (body.trim() === '') return { exists: true, data: {}, text };
    try {
        return { exists: true, data: JSON.parse(body), text };
    } catch (e) {
        throw new Error(`${file} を JSON として読めません（${e.message}）。壊さないよう、書き換えをやめました。`);
    }
}

/** 一時ファイルに書いてから置き換える（途中で読まれても壊れた中身を見せないように） */
function replaceFile(file, text) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp-hook-reminder';
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
}

/** 元の改行コードと BOM を保ち、書き換える前の中身を .bak-hook-reminder に残してから書く */
function writeJsonFile(file, data, originalText) {
    let text = JSON.stringify(data, null, 2) + '\n';
    if (originalText && originalText.includes('\r\n')) text = text.replace(/\n/g, '\r\n');
    if (originalText && originalText.startsWith('﻿')) text = '﻿' + text;
    if (originalText !== null && originalText !== undefined) {
        fs.writeFileSync(file + '.bak-hook-reminder', originalText);
    }
    replaceFile(file, text);
}

function loadReminders() {
    const { data } = readJsonFile(dataFile());
    const list = data && Array.isArray(data.reminders) ? data.reminders : [];
    return list.filter(r => r && typeof r.id === 'string' && typeof r.title === 'string'
        && typeof r.message === 'string');
}

function saveReminders(reminders) {
    const file = dataFile();
    writeJsonFile(file, { reminders }, readJsonFile(file).text);
}

/** settings.json を読む。読めないときや、設定の形（{ … }）でないときは、書き換える前に止める */
function readSettings() {
    const file = settingsFile();
    const { exists, data, text } = readJsonFile(file);
    if (exists && (data === null || typeof data !== 'object' || Array.isArray(data))) {
        throw new Error(`${file} の中身が設定の形（{ … }）になっていません。壊さないよう、書き換えをやめました。`);
    }
    return { file, exists, config: data || {}, text };
}

// ---------------------------------------------------------------------------
// 表示する文

function parseDeadline(value) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value));
    if (!m) return null;
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return d.getMonth() === Number(m[2]) - 1 && d.getDate() === Number(m[3]) ? d : null;
}

/** 期限までの日数（過ぎていれば負）。期限が無ければ null */
function daysLeft(reminder, now) {
    const deadline = reminder.deadline ? parseDeadline(reminder.deadline) : null;
    if (!deadline) return null;
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    return Math.round((deadline - today) / MS_PER_DAY);
}

/** 期限の表示（「12/20 まで あと3日」など）。期限が無ければ空。表示するたびに数え直す */
function deadlineText(reminder, now) {
    const days = daysLeft(reminder, now);
    if (days === null) return '';
    const deadline = parseDeadline(reminder.deadline);
    const md = `${deadline.getMonth() + 1}/${deadline.getDate()}`;
    if (days > 0) return `${md} まで あと${days}日`;
    if (days === 0) return `期限は今日 ${md}`;
    return `期限の ${md} を${-days}日過ぎています`;
}

/** 期限の近いものから並べる（期限の無いものは後ろ。同じなら足した順） */
function sortByDeadline(reminders, now) {
    return reminders
        .map((r, i) => ({ r, i, days: daysLeft(r, now) }))
        .sort((a, b) => {
            if (a.days === null && b.days === null) return a.i - b.i;
            if (a.days === null) return 1;
            if (b.days === null) return -1;
            return a.days - b.days || a.i - b.i;
        })
        .map(x => x.r);
}

/** 1 件分の色。期限を過ぎたら赤地に白、期限が近ければ赤、それ以外は黄色 */
function colorOf(reminder, now) {
    const days = daysLeft(reminder, now);
    if (days !== null && days < 0) return WHITE_ON_RED;
    if (days !== null && days <= NEAR_DAYS) return RED;
    return YELLOW;
}

/** 端末で 2 桁をとる文字か（漢字・かな・全角の記号・絵文字など。「…」は端末によって 2 桁なので 2 とみなす） */
function isWide(codePoint) {
    return codePoint === 0x2026
        || (codePoint >= 0x1100 && codePoint <= 0x115F)
        || (codePoint >= 0x2E80 && codePoint <= 0xA4CF)
        || (codePoint >= 0xAC00 && codePoint <= 0xD7A3)
        || (codePoint >= 0xF900 && codePoint <= 0xFAFF)
        || (codePoint >= 0xFE30 && codePoint <= 0xFE4F)
        || (codePoint >= 0xFF00 && codePoint <= 0xFF60)
        || (codePoint >= 0xFFE0 && codePoint <= 0xFFE6)
        || (codePoint >= 0x1F300 && codePoint <= 0x1FAFF)
        || (codePoint >= 0x20000 && codePoint <= 0x3FFFD);
}

/** 端末での表示の幅 */
function displayWidth(text) {
    let width = 0;
    for (const ch of text) width += isWide(ch.codePointAt(0)) ? 2 : 1;
    return width;
}

/**
 * 幅に収まらなければ、後ろを切って「…」を付ける。
 * かっこ書きの途中では切らず、閉じていないかっこの「（」の手前で切る（「（本番では動か…」のような切れ端が、逆の意味に読めないように）
 */
function fitWidth(text, maxWidth) {
    if (displayWidth(text) <= maxWidth) return text;
    let out = '';
    let width = 0;
    for (const ch of text) {
        const w = isWide(ch.codePointAt(0)) ? 2 : 1;
        if (width + w > maxWidth - 2) break;
        out += ch;
        width += w;
    }
    // 閉じていないかっこ書きがあれば、いちばん外側の「（」の手前まで戻す
    let depth = 0;
    let openAt = -1;
    for (let i = 0; i < out.length; i += 1) {
        const ch = out[i];
        if (ch === '（' || ch === '(') {
            if (depth === 0) openAt = i;
            depth += 1;
        } else if ((ch === '）' || ch === ')') && depth > 0) {
            depth -= 1;
        }
    }
    if (depth > 0) out = out.slice(0, openAt);
    return out + '…';
}

/**
 * ステータスラインに出す行。期限の近い順に 1 件 1 行で名前・期限・（注意）・内容を出し、最後の行に外し方を出す。リマインドが無ければ空。
 * 例：🔔 単価置換の流し直し（12/18 まで あと1日）：【注意】下見は作り直さない｜本番で単価の置き換えを、同じ下見の CSV で流し直す。12…
 *     　終わったら「単価置換の流し直しのリマインド、完了した」と伝えてください
 * 2 件以上のときの最後の行：　終わったら「単価置換の流し直しのリマインド、完了した」のように伝えてください（4 件以上なら、後ろに「ほか N 件は…」が続く）
 * 複数行が出ない版の Claude Code でも、期限のいちばん近いリマインドが 1 行目に出る
 */
function statusLineLines(reminders, now, withColor, columns) {
    if (reminders.length === 0) return [];
    const paint = (color, text) => (withColor ? `${color}${text}${RESET}` : text);
    const maxWidth = Math.max(40, columns - 2);
    const sorted = sortByDeadline(reminders, now);
    const lines = sorted.slice(0, MAX_SHOWN).map(r => {
        const deadline = deadlineText(r, now);
        const head = `🔔 ${r.title}${deadline ? `（${deadline}）` : ''}`;
        let line = paint(colorOf(r, now), head);
        let room = maxWidth - displayWidth(head);
        let separator = '：';
        // 取り返しのつかない注意は、本文の長さに関係なく見えるよう、名前と期限のすぐ後ろに出す
        if (r.caution) {
            const caution = `${CAUTION_LABEL}${r.caution}`;
            line += paint(PLAIN_YELLOW, '：') + paint(WHITE_ON_RED, caution);
            room -= displayWidth(`：${caution}`);
            separator = '｜';
        }
        // 名前や注意が長くて内容を出す場所がほとんど残らないときは、内容を出さない
        const body = room >= 10 ? fitWidth(`${separator}${r.message}`, room) : '';
        return line + (body ? paint(PLAIN_YELLOW, body) : '');
    });
    // 外し方は、幅で切れないよう「ほか N 件」より先に出す。2 件以上のときは、期限のいちばん近いリマインドの名前を例にする
    const notes = [`終わったら「${sorted[0].title}のリマインド、完了した」${sorted.length === 1 ? 'と' : 'のように'}伝えてください`];
    if (sorted.length > MAX_SHOWN) notes.push(`ほか ${sorted.length - MAX_SHOWN} 件は「リマインドの一覧を見せて」で見られます`);
    lines.push(paint(PLAIN_YELLOW, fitWidth(`　${notes.join('。')}`, maxWidth)));
    return lines;
}

// ---------------------------------------------------------------------------
// ステータスラインを置く・外す

/** ステータスラインを置く。変えたら true。ほかのステータスラインがあるときは書き換えずに止める */
function installStatusLine(config) {
    const command = statusLineCommand();
    if (config.statusLine && !isOurStatusLine(config.statusLine)) {
        throw new Error('ほかのステータスラインが設定されているので、リマインドを出せません（'
            + `${JSON.stringify(config.statusLine)}）。壊さないよう、書き換えをやめました。`);
    }
    if (config.statusLine && config.statusLine.command === command) return false;
    // 無いときは足し、スクリプトの場所が変わっていたら書き換える
    config.statusLine = { type: 'command', command };
    return true;
}

/** このスクリプトのステータスラインを外す。変えたら true */
function uninstallStatusLine(config) {
    if (!isOurStatusLine(config.statusLine)) return false;
    delete config.statusLine;
    return true;
}

/** 前の版が置いた Stop フックを外す（返答の下に出すのはやめたため）。Stop や hooks が空になったら、そのキーごと外す。変えたら true */
function removeOldStopHook(config) {
    if (!config.hooks || !Array.isArray(config.hooks.Stop)) return false;
    let changed = false;
    const groups = [];
    for (const group of config.hooks.Stop) {
        if (!group || !Array.isArray(group.hooks)) {
            groups.push(group);
            continue;
        }
        const handlers = group.hooks.filter(h => !(h && isOldStopHook(h.command)));
        if (handlers.length !== group.hooks.length) changed = true;
        if (handlers.length > 0) groups.push(Object.assign({}, group, { hooks: handlers }));
    }
    if (!changed) return false;
    if (groups.length > 0) config.hooks.Stop = groups;
    else delete config.hooks.Stop;
    if (Object.keys(config.hooks).length === 0) delete config.hooks;
    return true;
}

/**
 * 一覧を保存し、ステータスラインを一覧に合わせる（1 件以上あれば置き、無ければ外す）。
 * settings.json が読めないときや、ほかのステータスラインがあるときは、一覧も書き換えずに止まる。変えたことの説明を返す
 */
function saveAndSync(reminders) {
    const settings = readSettings();
    const config = settings.config;
    const changes = [];
    if (reminders.length > 0) {
        if (installStatusLine(config)) changes.push('ステータスラインを置きました');
    } else if (uninstallStatusLine(config)) {
        changes.push('ステータスラインを外しました');
    }
    if (removeOldStopHook(config)) changes.push('前の版が置いた Stop フック（返答の下に出すもの）を外しました');
    saveReminders(reminders);
    if (changes.length > 0) writeJsonFile(settings.file, config, settings.text);
    return changes.map(c => `${c}（${settings.file}）`);
}

/** settings.json を読み直して、ステータスラインに出る状態かを 1 行で返す（list と、足す・直す・外すのあとの確かめ） */
function stateLine(reminders) {
    let statusLine;
    try {
        statusLine = readSettings().config.statusLine;
    } catch (e) {
        return `警告：${e.message}`;
    }
    const ours = isOurStatusLine(statusLine);
    if (reminders.length > 0 && ours && statusLine.command === statusLineCommand()) {
        return `表示：あり（ステータスライン・${settingsFile()}）`;
    }
    if (reminders.length === 0 && !ours) return '表示：なし（リマインドが無いため）';
    if (reminders.length > 0 && ours) {
        return `警告：ステータスラインが、別の場所のスクリプトを指しています（${statusLine.command}）。update を実行すると、今の場所に直ります。`;
    }
    if (reminders.length > 0 && statusLine) {
        return `警告：ほかのステータスラインが設定されているので、リマインドが出ません（${settingsFile()}）。`;
    }
    if (reminders.length > 0) {
        return `警告：リマインドが ${reminders.length} 件あるのに、${settingsFile()} にステータスラインがありません（出ません）。update を実行すると直ります。`;
    }
    return `警告：リマインドが無いのに、${settingsFile()} にこのスクリプトのステータスラインが残っています。`;
}

// ---------------------------------------------------------------------------
// コマンド

/** 足す・直す・外すは、Claude Code の中から動かしたときだけ受け付ける（Claude Code は、自分が動かすコマンドに CLAUDECODE=1 を付ける） */
function assertInsideClaudeCode() {
    if (process.env.CLAUDECODE === '1') return;
    throw new Error('このスキルは Claude Code 専用です。リマインドを足す・直す・外すときは、Claude Code の中から動かしてください'
        + '（ほかのツールから動かすと、そのツールではなく Claude Code の設定が書き換わるため）。'
        + '環境変数 CLAUDECODE を自分で付けて動かし直さず、ここで止めて、このことを利用者に伝えてください。');
}

function parseArgs(argv) {
    const options = {};
    for (let i = 0; i < argv.length; i += 1) {
        const key = argv[i];
        if (!key.startsWith('--')) throw new Error(`引数「${key}」が分かりません。`);
        const value = argv[i + 1];
        if (value === undefined || value.startsWith('--')) throw new Error(`${key} の値がありません。`);
        options[key.slice(2)] = value;
        i += 1;
    }
    return options;
}

/** 本文は 1 行で持つので、改行は空白 1 つにまとめる */
function oneLine(text) {
    return text.replace(/\s*[\r\n]+\s*/g, ' ').trim();
}

function readMessage(options) {
    if (options['message-file'] !== undefined) {
        const text = fs.readFileSync(options['message-file'], 'utf8').replace(/^﻿/, '');
        return oneLine(text);
    }
    return options.message !== undefined ? oneLine(String(options.message)) : undefined;
}

function localIso(date) {
    const pad = n => String(n).padStart(2, '0');
    const offset = -date.getTimezoneOffset();
    const sign = offset >= 0 ? '+' : '-';
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
        + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
        + `${sign}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
}

function newId(now) {
    return 'r' + localIso(now).slice(0, 19).replace(/[-:T]/g, '');
}

function validateDeadline(value) {
    if (value === undefined || value === 'none') return undefined;
    if (!parseDeadline(value)) throw new Error(`--deadline は YYYY-MM-DD で書いてください（「${value}」）。`);
    return value;
}

function findReminder(reminders, id) {
    if (!id) throw new Error('--id を指定してください（node reminder.js list で確かめられます）。');
    const reminder = reminders.find(r => r.id === id);
    if (!reminder) throw new Error(`id「${id}」のリマインドはありません（node reminder.js list で確かめられます）。`);
    return reminder;
}

/** 1 件分の説明（list と、足す・直すのあとに出す） */
function describe(reminder, now) {
    const lines = [`- ${reminder.title}（id: ${reminder.id}・期限：${deadlineText(reminder, now) || 'なし'}）`];
    if (reminder.caution) lines.push(`  注意：${reminder.caution}`);
    lines.push(`  内容：${reminder.message}`);
    lines.push(`  外し方：「${reminder.title}のリマインド、完了した」と伝える`);
    return lines;
}

/** --caution を読む。update で「none」なら外す（null を返す）。指定が無ければ undefined */
function readCaution(options) {
    if (options.caution === undefined) return undefined;
    if (options.caution === 'none') return null;
    const caution = oneLine(String(options.caution));
    if (!caution) throw new Error('--caution が空です。');
    return caution;
}

/** 注意が長いときの知らせ（長いと、ステータスラインで本文の見える幅が無くなるため） */
function cautionWarnings(reminder) {
    const length = reminder.caution ? [...reminder.caution].length : 0;
    if (length <= CAUTION_MAX_CHARS) return [];
    return [`警告：注意が ${length} 字と長いので、本文が見えにくくなります。${CAUTION_MAX_CHARS} 字ほどまでに縮めてください。`];
}

/** ステータスラインに出る行（色なし・幅は DEFAULT_COLUMNS）。list と、足す・直す・外すのあとに出す */
function statusLinePreview(reminders, now) {
    const lines = ['ステータスライン：'];
    for (const line of statusLineLines(reminders, now, false, DEFAULT_COLUMNS)) lines.push(`  ${line}`);
    return lines;
}

/** 足す・直す・外すのあとに出す、ステータスラインの文と状態 */
function resultTail(reminders, changes, now) {
    const lines = [];
    if (reminders.length > 0) lines.push(...statusLinePreview(reminders, now));
    lines.push(...changes);
    lines.push(stateLine(reminders));
    return lines;
}

function commandAdd(options, now) {
    const title = options.title !== undefined ? String(options.title).trim() : '';
    const message = readMessage(options);
    if (!title) throw new Error('--title（リマインドの名前）を指定してください。');
    if (!message) throw new Error('--message か --message-file で本文を指定してください。');
    const reminders = loadReminders();
    const id = options.id !== undefined ? options.id : newId(now);
    if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(id)) throw new Error(`--id は英数字とハイフンで書いてください（「${id}」）。`);
    if (reminders.some(r => r.id === id)) throw new Error(`id「${id}」のリマインドはもうあります。`);
    if (reminders.some(r => r.title === title)) throw new Error(`名前「${title}」のリマインドはもうあります。別の名前にしてください。`);
    const reminder = { id, title, message, createdAt: localIso(now) };
    const caution = readCaution(options);
    if (caution === null) throw new Error('--caution none は update で注意を外すときに使います。');
    if (caution) reminder.caution = caution;
    const deadline = validateDeadline(options.deadline);
    if (deadline) reminder.deadline = deadline;
    reminders.push(reminder);
    const changes = saveAndSync(reminders);
    return ['リマインドを足しました。', ...describe(reminder, now), ...cautionWarnings(reminder),
        ...resultTail(reminders, changes, now)].join('\n');
}

function commandUpdate(options, now) {
    const reminders = loadReminders();
    const reminder = findReminder(reminders, options.id);
    if (options.title !== undefined) {
        const title = String(options.title).trim();
        if (!title) throw new Error('--title が空です。');
        if (reminders.some(r => r !== reminder && r.title === title)) throw new Error(`名前「${title}」のリマインドはもうあります。`);
        reminder.title = title;
    }
    const message = readMessage(options);
    if (message !== undefined) {
        if (!message) throw new Error('本文が空です。');
        reminder.message = message;
    }
    const caution = readCaution(options);
    if (caution === null) delete reminder.caution;
    else if (caution) reminder.caution = caution;
    if (options.deadline !== undefined) {
        const deadline = validateDeadline(options.deadline);
        if (deadline) reminder.deadline = deadline;
        else delete reminder.deadline;
    }
    reminder.updatedAt = localIso(now);
    const changes = saveAndSync(reminders);
    return ['リマインドを直しました。', ...describe(reminder, now), ...cautionWarnings(reminder),
        ...resultTail(reminders, changes, now)].join('\n');
}

function commandDone(options, now) {
    const reminders = loadReminders();
    const reminder = findReminder(reminders, options.id);
    const rest = reminders.filter(r => r !== reminder);
    const changes = saveAndSync(rest);
    const lines = [`リマインド「${reminder.title}」（id: ${reminder.id}）を外しました。残りのリマインド：${rest.length}件`];
    for (const r of sortByDeadline(rest, now)) lines.push(`残り：${r.title}（期限：${deadlineText(r, now) || 'なし'}）`);
    lines.push(...resultTail(rest, changes, now));
    return lines.join('\n');
}

function commandList(now) {
    const reminders = loadReminders();
    const lines = [`リマインド：${reminders.length}件（${dataFile()}）`];
    for (const r of sortByDeadline(reminders, now)) lines.push(...describe(r, now));
    if (reminders.length > 0) lines.push(...statusLinePreview(reminders, now));
    lines.push(stateLine(reminders));
    return lines.join('\n');
}

/** ステータスラインとして動く。Claude Code の表示を乱さないよう、失敗しても何も出さずに終える（終了コードは 0） */
function commandStatusLine() {
    try {
        const columns = Number(process.env.COLUMNS) || DEFAULT_COLUMNS;
        const lines = statusLineLines(loadReminders(), new Date(), true, columns);
        if (lines.length > 0) process.stdout.write(lines.join('\n') + '\n');
    } catch (e) {
        // 何も出さない
    }
}

function main() {
    const [command, ...rest] = process.argv.slice(2);
    if (command === 'statusline') {
        commandStatusLine();
        return;
    }
    if (command === 'hook') {
        // 前の版の Stop フックが残っていても、返答の下にエラーを出さないよう、何もせずに終える
        return;
    }
    const now = new Date();
    try {
        if (command === 'add' || command === 'update' || command === 'done') assertInsideClaudeCode();
        let result;
        if (command === 'add') result = commandAdd(parseArgs(rest), now);
        else if (command === 'update') result = commandUpdate(parseArgs(rest), now);
        else if (command === 'done') result = commandDone(parseArgs(rest), now);
        else if (command === 'list') result = commandList(now);
        else {
            console.log(HELP);
            process.exitCode = command === undefined || command === 'help' || command === '--help' ? 0 : 1;
            return;
        }
        console.log(result);
    } catch (e) {
        console.error(e.message);
        process.exitCode = 1;
    }
}

main();
