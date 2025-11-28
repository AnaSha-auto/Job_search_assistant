import { Actor, log } from 'apify';
import { firecrawlScrape, firecrawlBatch } from './firecrawl.js';
import { jobSchema, companySchema } from './extract_schemas.js';
import { generateEmail, generateCheatSheet } from './llm.js';