// Apify SDK + Crawlee starter for Niche Crypto Governance scraper
import { Actor } from 'apify';
import { CheerioCrawler, Dataset } from 'crawlee';

// Initialize Actor
await Actor.init();

const input = (await Actor.getInput()) ?? {};
const {
  startUrls = ['https://snapshot.org/'],
  maxRequestsPerCrawl = 200,
  useBrowser = false,
} = input;

// NOTE: This scaffold uses CheerioCrawler by default. For Snapshot (client-side rendered)
// or other JS-heavy proposal UIs, set useBrowser=true and convert to PlaywrightCrawler.
const proxyConfiguration = await Actor.createProxyConfiguration();

const crawler = new CheerioCrawler({
  proxyConfiguration,
  maxRequestsPerCrawl,
  async requestHandler({ enqueueLinks, request, $, log }) {
    const url = request.loadedUrl ?? request.url;
    log.info('Processing', { url });

    // Enqueue likely proposal pages/space pages and related links
    await enqueueLinks({
      globs: [
        '**/proposal/**',
        '**/proposals/**',
        '**/snapshot.org/**',
        '**/forum/**',
        '**/discourse/**',
        '**/github.com/**/issues/**',
      ],
    });

    // Heuristics to decide if this is a governance/proposal page
    const isProposal =
      url.includes('/proposal') ||
      url.includes('/proposals') ||
      url.includes('/proposal/') ||
      $('meta[name="og:type"]').attr('content') === 'article' ||
      $('h1').text().toLowerCase().includes('proposal') ||
      /proposal|vote|snapshot|governance|governance proposal/i.test($('body').text().slice(0, 400));

    if (!isProposal) {
      log.debug('Not a proposal page — skipping structured extraction', { url });
      return;
    }

    try {
      // Generic extraction attempts (works for many static pages)
      const title = $('h1').first().text().trim() || $('meta[property="og:title"]').attr('content') || '';
      const author =
        $('[rel="author"]').first().text().trim() ||
        $('meta[name="author"]').attr('content') ||
        $('.author, .proposal-author, .byline').first().text().replace(/by/i, '').trim() ||
        '';
      const date =
        $('time').first().attr('datetime') ||
        $('meta[property="article:published_time"]').attr('content') ||
        $('.date, .posted-on').first().text().trim() ||
        '';

      // Try JSON-LD or structured data
      let jsonLd = null;
      $('script[type="application/ld+json"]').each((i, el) => {
        try {
          const t = JSON.parse($(el).text());
          if (t && (t['@type'] === 'Article' || t['@type'] === 'BlogPosting')) {
            jsonLd = t;
          }
        } catch (e) {
          // ignore
        }
      });

      // Platform detection and id extraction
      let platform = '';
      let proposal_id = '';
      if (url.includes('snapshot.org')) {
        platform = 'snapshot';
        const m = url.match(/#\/([^/]+)\/proposal\/(.+)/) || url.match(/proposal\/([^/]+)/);
        if (m) proposal_id = m[2] || m[1] || '';
      } else if (url.includes('github.com')) {
        platform = 'github';
        const m = url.match(/issues\/(\d+)/);
        if (m) proposal_id = m[1];
      } else {
        platform = (new URL(url)).hostname;
      }

      // Summary/body extraction
      const summary =
        $('meta[name="description"]').attr('content') ||
        $('meta[property="og:description"]').attr('content') ||
        $('article').first().text().slice(0, 1000).trim() ||
        $('div.prose, .proposal-body, .content').first().text().slice(0, 1000).trim() ||
        '';

      // Choices and votes heuristics: look for elements mentioning votes, choices, results
      const choices = [];
      const totalVotesCandidates = [];

      // Common Snapshot/Forum patterns
      $('[class*="choice"], [class*="vote"], .vote, .result, .score, .choices').each((i, el) => {
        const txt = $(el).text().trim();
        if (!txt) return;
        // Extract "Choice — 123 votes" style
        const m = txt.match(/(.{1,120})\s+[-—:]\s+([\d,\.]+)\s*(votes|vote)?/i);
        if (m) {
          choices.push({ name: m[1].trim(), votes: m[2].replace(/,/g, '').trim() });
        } else if (txt.match(/votes|voted|voters/i)) {
          totalVotesCandidates.push(txt);
        } else {
          // generic fallback: store text as a choice candidate
          choices.push({ name: txt });
        }
      });

      // Fallback: scan text for "(123 votes)" patterns
      const bodyText = $('body').text();
      const inlineChoiceMatches = Array.from(bodyText.matchAll(/([A-Za-z0-9 \-_\u00C0-\u017F]{2,80})\s*\(?\s*([\d,]+)\s*votes?\s*\)?/gi));
      for (const m of inlineChoiceMatches) {
        choices.push({ name: m[1].trim(), votes: m[2].replace(/,/g, '') });
      }

      // Total votes heuristic
      let total_votes = '';
      if (choices.length) {
        const sum = choices.reduce((acc, c) => acc + (Number(c.votes || 0) || 0), 0);
        if (sum > 0) total_votes = String(sum);
      } else if (totalVotesCandidates.length) {
        total_votes = totalVotesCandidates.shift();
      } else if (jsonLd && jsonLd.interactionStatistic) {
        total_votes = String(jsonLd.interactionStatistic.userInteractionCount || '');
      }

      // Tags / space / categories
      const tags = [];
      $('[class*="tag"], .tag, .labels, .topic').each((i, el) => {
        const t = $(el).text().trim();
        if (t) tags.push(t);
      });

      // Save structured record
      await Dataset.pushData({
        title: title || (jsonLd && jsonLd.headline) || '',
        platform,
        proposal_id: proposal_id || (jsonLd && jsonLd.identifier) || '',
        url,
        author,
        date,
        summary,
        choices,
        total_votes,
        tags,
      });

      log.info('Saved proposal metadata', { url, title, platform, proposal_id });
    } catch (err) {
      log.warning('Extraction failed', { url, error: err.message });
    }
  },
});

await crawler.run(startUrls);

await Actor.exit();
