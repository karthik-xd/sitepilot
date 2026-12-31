import crypto from 'node:crypto';
import { assertSafeCrawlUrl, deriveSiteId } from './site-crawler.js';

/**
 * Asynchronous background job manager for non-blocking web scraping,
 * structured info extraction, and background AI command execution.
 */
export class BackgroundJobManager {
  constructor({ crawler, planner, store, config }) {
    this.crawler = crawler;
    this.planner = planner;
    this.store = store;
    this.config = config;
    this.jobs = new Map();
    this.controllers = new Map();
    this.activeCrawlSites = new Set();
  }

  /**
   * Queue a non-blocking background crawl & multi-type info extraction job.
   */
  startBackgroundCrawl({ url, siteId, maxPages = 15, maxDepth = 2, pathPrefix = '', reason = 'manual' }) {
    const valid = assertSafeCrawlUrl(url, this.config.allowPrivateCrawl);
    const resolvedSiteId = siteId || deriveSiteId(valid.origin);

    // Avoid duplicate concurrent background crawls for the same site
    if (this.activeCrawlSites.has(resolvedSiteId)) {
      const existing = Array.from(this.jobs.values()).find(
        (j) => j.siteId === resolvedSiteId && j.type === 'scrape' && j.status === 'running'
      );
      if (existing) return existing;
    }

    const job = this.#createJob({
      type: 'scrape',
      siteId: resolvedSiteId,
      targetUrl: valid.toString(),
      query: `Scrape & extract info (${reason})`,
    });

    const controller = new AbortController();
    this.controllers.set(job.id, controller);
    this.activeCrawlSites.add(resolvedSiteId);

    queueMicrotask(async () => {
      job.status = 'running';
      try {
        const result = await this.crawler.crawlSite(valid.toString(), {
          siteId: resolvedSiteId,
          maxPages,
          maxDepth,
          pathPrefix,
          signal: controller.signal,
          onPage: ({ page, parsed, pagesDone, queued }) => {
            job.progress.pagesDone = pagesDone;
            job.progress.queued = queued;
            job.progress.currentUrl = page.url;
            job.extracted.chunks += page.chunks;
            job.extracted.controls += page.elements;
            job.extracted.images += page.images;
            job.extracted.videos += page.videos;
            job.extracted.documents += page.documents;
            job.extracted.tables += page.tables;

            const emails = parsed.textContent.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
            const phones = (parsed.textContent.match(/(?:\+\d{1,3}[\s-]?)?(?:\(?\d{2,5}\)?[\s-]?){2,4}\d{3,6}/g) || [])
              .map((p) => p.trim())
              .filter((p) => p.replace(/\D/g, '').length >= 7 && p.replace(/\D/g, '').length <= 15);
            for (const em of emails) job._emails.add(em);
            for (const ph of phones) job._phones.add(ph);
            job.extracted.emails = job._emails.size;
            job.extracted.phones = job._phones.size;
          },
        });

        job.status = controller.signal.aborted ? 'cancelled' : 'completed';
        job.finishedAt = new Date().toISOString();
        job.result = {
          pagesIndexed: result.pagesIndexed,
          emailsSample: Array.from(job._emails).slice(0, 10),
          phonesSample: Array.from(job._phones).slice(0, 10),
          errorsCount: result.errors.length,
        };
      } catch (err) {
        job.status = 'failed';
        job.finishedAt = new Date().toISOString();
        job.error = err.message;
      } finally {
        this.activeCrawlSites.delete(resolvedSiteId);
        this.controllers.delete(job.id);
      }
    });

    return this.#serializeJob(job);
  }

  /**
   * Queue a background AI command that optionally crawls a target URL first,
   * then executes extraction/planning asynchronously and stores the result.
   */
  startBackgroundCommand({ siteId, query, url = '', maxPages = 10 }) {
    const resolvedSiteId = siteId || (url ? deriveSiteId(new URL(url).origin) : 'default');
    const job = this.#createJob({
      type: 'command',
      siteId: resolvedSiteId,
      targetUrl: url || '',
      query,
    });

    const controller = new AbortController();
    this.controllers.set(job.id, controller);

    queueMicrotask(async () => {
      job.status = 'running';
      try {
        if (url) {
          assertSafeCrawlUrl(url, this.config.allowPrivateCrawl);
          const existingPages = this.store.getSitePages(resolvedSiteId);
          if (existingPages.length < 2) {
            const crawlRes = await this.crawler.crawlSite(url, {
              siteId: resolvedSiteId,
              maxPages,
              maxDepth: 2,
              signal: controller.signal,
              onPage: ({ page, pagesDone, queued }) => {
                job.progress.pagesDone = pagesDone;
                job.progress.queued = queued;
                job.progress.currentUrl = page.url;
                job.extracted.chunks += page.chunks;
                job.extracted.controls += page.elements;
                job.extracted.images += page.images;
                job.extracted.videos += page.videos;
                job.extracted.documents += page.documents;
                job.extracted.tables += page.tables;
              },
            });
            job.progress.pagesDone = crawlRes.pagesIndexed;
          }
        }

        if (controller.signal.aborted) {
          job.status = 'cancelled';
          job.finishedAt = new Date().toISOString();
          return;
        }

        const plan = await this.planner.plan({
          siteId: resolvedSiteId,
          sessionId: `bg_${job.id}`,
          query,
          snapshot: url ? { url, origin: new URL(url).origin, title: resolvedSiteId, elements: [], sections: [] } : null,
          modePreference: 'auto',
        });

        job.status = 'completed';
        job.finishedAt = new Date().toISOString();
        job.result = {
          mode: plan.mode,
          intent: plan.intent,
          answer: plan.answer,
          citations: plan.citations || [],
          steps: plan.steps || [],
          provider: plan.provider,
        };
      } catch (err) {
        job.status = 'failed';
        job.finishedAt = new Date().toISOString();
        job.error = err.message;
      } finally {
        this.controllers.delete(job.id);
      }
    });

    return this.#serializeJob(job);
  }

  listJobs(limit = 25) {
    return Array.from(this.jobs.values())
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map((j) => this.#serializeJob(j));
  }

  getJob(jobId) {
    const job = this.jobs.get(jobId);
    return job ? this.#serializeJob(job) : null;
  }

  cancelJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    const ctrl = this.controllers.get(jobId);
    if (ctrl) ctrl.abort();
    if (job.status === 'running' || job.status === 'queued') {
      job.status = 'cancelled';
      job.finishedAt = new Date().toISOString();
    }
    return this.#serializeJob(job);
  }

  #createJob({ type, siteId, targetUrl, query }) {
    const id = 'job_' + crypto.randomBytes(4).toString('hex');
    const job = {
      id,
      type,
      siteId,
      targetUrl,
      query,
      status: 'queued',
      createdAt: new Date().toISOString(),
      finishedAt: null,
      progress: { pagesDone: 0, queued: 0, currentUrl: targetUrl },
      extracted: {
        chunks: 0,
        controls: 0,
        images: 0,
        videos: 0,
        documents: 0,
        tables: 0,
        emails: 0,
        phones: 0,
      },
      _emails: new Set(),
      _phones: new Set(),
      result: null,
      error: null,
    };
    this.jobs.set(id, job);
    // Prune oldest jobs beyond 80 entries
    if (this.jobs.size > 80) {
      const oldest = Array.from(this.jobs.keys())[0];
      this.jobs.delete(oldest);
    }
    return job;
  }

  #serializeJob(job) {
    return {
      id: job.id,
      type: job.type,
      siteId: job.siteId,
      targetUrl: job.targetUrl,
      query: job.query,
      status: job.status,
      createdAt: job.createdAt,
      finishedAt: job.finishedAt,
      progress: job.progress,
      extracted: job.extracted,
      result: job.result,
      error: job.error,
    };
  }
}
