'use strict';

const parseAddresses = require('nodemailer/lib/addressparser');

const { compile } = require('html-to-text');

const convertHtml = compile({
  wordwrap: false,
  selectors: [
    { selector: 'head', format: 'skip' },
    { selector: 'style', format: 'skip' },
    { selector: 'script', format: 'skip' },
    { selector: 'noscript', format: 'skip' },
    { selector: 'template', format: 'skip' },
    { selector: 'svg', format: 'skip' },
    { selector: 'canvas', format: 'skip' },
    { selector: 'iframe', format: 'skip' },
    { selector: 'object', format: 'skip' },
    { selector: 'img', format: 'skip' },
    { selector: 'picture', format: 'skip' },
    { selector: 'video', format: 'skip' },
    { selector: 'audio', format: 'skip' },
    { selector: 'source', format: 'skip' },
    { selector: 'form', format: 'skip' },
    { selector: '[hidden]', format: 'skip' },
    { selector: '[aria-hidden="true"]', format: 'skip' },
    { selector: '[style*="display:none"]', format: 'skip' },
    { selector: '[style*="display: none"]', format: 'skip' },
    { selector: '[style*="visibility:hidden"]', format: 'skip' },
    { selector: '[style*="visibility: hidden"]', format: 'skip' },
    { selector: '[style*="opacity:0"]', format: 'skip' },
    { selector: '[style*="opacity: 0"]', format: 'skip' },
    { selector: '[style*="font-size:0"]', format: 'skip' },
    { selector: '[style*="font-size: 0"]', format: 'skip' },
    { selector: 'a', format: 'inline' },
    { selector: 'h1', options: { uppercase: false } },
    { selector: 'h2', options: { uppercase: false } },
    { selector: 'h3', options: { uppercase: false } },
    { selector: 'h4', options: { uppercase: false } },
    { selector: 'h5', options: { uppercase: false } },
    { selector: 'h6', options: { uppercase: false } }
  ],
  limits: {
    maxDepth: 60,
    maxChildNodes: 10000,
    maxInputLength: 500000
  }
});

function cleanPlainText(value) {
  return String(value || '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[\t\f\v]+/g, ' ')
    .replace(/ +\n/g, '\n')
    .replace(/\n +/g, '\n')
    .replace(/ {2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function looksLikeHtml(value) {
  return /<\s*(?:!doctype|html|head|body|title|meta|link|style|script|table|thead|tbody|tr|td|div|p|span|br|a|img|section|article|header|footer|h[1-6]|ul|ol|li|b|i|em|strong|small|a|pre|code|font)\b/i
    .test(String(value || ''));
}

function htmlToVisibleText(value) {
  const source = String(value || '').trim();
  if (!source) return '';
  try {
    return cleanPlainText(convertHtml(source));
  } catch (_error) {
    return cleanPlainText(source
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<[^>]+>/g, ' '));
  }
}

function extractBodyText(text, html) {
  const htmlSource = String(html || '').trim();
  if (htmlSource) {
    const visibleHtmlText = htmlToVisibleText(htmlSource);
    if (visibleHtmlText) return visibleHtmlText;
  }

  const textSource = String(text || '').trim();
  return looksLikeHtml(textSource) ? htmlToVisibleText(textSource) : cleanPlainText(textSource);
}

function decodeIcloudRelayAddress(address) {
  const source = String(address || '').trim();
  const match = source.match(/^(.+)_at_(.+)_([a-z0-9]+)_([a-z0-9]+)@icloud\.com$/i);
  if (!match) return source;
  const localPart = match[1];
  const domain = match[2].replace(/_/g, '.');
  if (!localPart || !domain.includes('.') || !/^[a-z0-9.-]+$/i.test(domain)) return source;
  return `${localPart}@${domain}`;
}

function publicSenderText(value) {
  const source = String(value || '').trim();
  const namedAddress = source.match(/^\s*("(?:[^"\\]|\\.)*"|[^<]+?)\s*<\s*([^>]+)\s*>\s*$/);
  if (!namedAddress) return decodeIcloudRelayAddress(source);
  const name = namedAddress[1]
    .trim()
    .replace(/^"|"$/g, '')
    .replace(/\\(["\\])/g, '$1')
    .trim();
  const address = decodeIcloudRelayAddress(namedAddress[2]);
  return name ? `${name} <${address}>` : address;
}

function publicSenderName(value) {
  const sender = publicSenderText(value);
  const namedAddress = sender.match(/^(.+?)\s*<[^>]+>$/);
  if (namedAddress) return namedAddress[1].trim();
  if (sender.includes('@')) return sender.split('@')[0].trim();
  return sender;
}

function normalizeText(value) {
  return extractBodyText(value, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractCode(subject, text, html) {
  const source = normalizeText(`${subject || ''}\n${text || ''}\n${html || ''}`).slice(0, 200000);
  const token = '((?:\\d[ -]?){4,8}|[A-Z0-9]{4,10})(?![A-Z0-9])';
  const patterns = [
    { confidence: 100, regex: new RegExp(`(?:验证码|校验码|动态码|安全码|verification\\s*code|security\\s*code|one[- ]?time\\s*(?:password|code)|\\botp\\b)(?:\\s*(?:is|为|是))?\\s*[:：#-]?\\s*${token}`, 'ig') },
    { confidence: 90, regex: new RegExp(`${token}[^A-Z0-9]{0,30}(?:是你的验证码|is your verification code|is your security code|is your code)`, 'ig') },
    { confidence: 70, regex: /(?:^|\s)(\d{4,8})(?:\s|$)/g }
  ];

  for (const { confidence, regex } of patterns) {
    let match;
    while ((match = regex.exec(source)) !== null) {
      const code = match[1].replace(/[ -]/g, '').toUpperCase();
      if (/^(19|20)\d{2}$/.test(code)) continue;
      if (/^\d+$/.test(code) && new Set(code).size === 1) continue;
      if (!/\d/.test(code)) continue;
      return { code, confidence };
    }
  }
  return null;
}

function recipientAddresses(rawHeaders) {
  const unfolded = String(rawHeaders || '').split(/\r?\n\r?\n/, 1)[0].replace(/\r?\n[ \t]+/g, ' ');
  const addresses = new Set();
  for (const line of unfolded.split(/\r?\n/)) {
    const field = /^(?:delivered-to|x-original-to|envelope-to|x-envelope-to|to|cc):\s*(.*)$/i.exec(line);
    if (!field) continue;
    for (const entry of parseAddresses(field[1], { flatten: true })) {
      if (entry.address) addresses.add(entry.address.trim().toLowerCase());
    }
  }
  return addresses;
}

function findAlias(rawHeaders, aliases) {
  const recipients = rawHeaders instanceof Set ? rawHeaders : recipientAddresses(rawHeaders);
  const matches = aliases.filter(alias => recipients.has(alias.address.toLowerCase()));
  return matches.length === 1 && matches[0].enabled !== false ? matches[0] : null;
}

module.exports = { extractBodyText, extractCode, recipientAddresses, findAlias, normalizeText, publicSenderName, publicSenderText };
