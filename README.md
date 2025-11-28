# Job Intelligence & Interview Prep Generator

This actor takes a job posting URL, extracts structured job and company information, crawls related pages (LinkedIn → company website), gathers insights, and generates an outreach email plus a full interview cheat sheet using the OpenAI API. It combines multi-hop crawling, readability extraction, link classification, and LLM reasoning in one automated workflow.

---

## ✨ What This Actor Does

### 1. Scrapes the Job Posting
- Loads the job page via Playwright  
- Expands LinkedIn job descriptions if present  
- Cleans and extracts readable content using Mozilla Readability  
- Pulls job title, company name, description, and related links  

### 2. Follows Company Trails
- Identifies “Company”, “About”, “Careers”, and official website links  
- Crawls the company’s site with a domain-bounded crawler  
- Extracts:
  - company overview  
  - mission/values  
  - FAQs  
  - product & service descriptions  
  - office locations  
  - tech stack (auto-detected from text)  
- Collects “signal pages” (blog posts, updates, press)

### 3. AI-Powered Output
If `OPENAI_API_KEY` is set, the actor generates:

#### 📩 Personalized Outreach Email  
#### 📘 Interview Cheat Sheet  
(overview, talking points, STAR Q&A, metrics, 30/60/90 plan, red flags, and sources)

---

## 📦 Tech Stack
- Node.js  
- Apify SDK  
- Playwright  
- Mozilla Readability  
- jsdom  
- OpenAI API  

---

## 🧩 Input Example

```json
{
  "startUrls": [
    { "url": "https://www.linkedin.com/jobs/view/123" }
  ],
  "maxDepth": 2,
  "tone": "professional"
}
```

---

## 🧪 Output Example

```json
{
  "job": {},
  "company": {},
  "email": "Generated outreach email...",
  "cheatSheet": "Interview prep...",
  "sources": []
}
```

---

## 🔧 Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| OPENAI_API_KEY | optional | Enables LLM content generation |
| OPENAI_MODEL | optional | Defaults to gpt-4o-mini |

---

## 🚀 Running Locally

```bash
npm install
npm start
```

`INPUT.json`:

```json
{
  "startUrls": [{ "url": "https://example.com/job" }]
}
```

Set your API key:

```bash
export OPENAI_API_KEY="sk-..."
```

---

## 🐳 Docker

```bash
docker build -t job-intel .
docker run -e OPENAI_API_KEY=yourKey job-intel
```

---

## 💡 Use Cases
- Job search automation  
- Interview prep platforms  
- Career-coaching tools  
- Recruiter workflow automation  
- Company intelligence tools  

---

## 📌 Notes
- Depth-limited crawling prevents runaway discovery  
- Readability ensures only meaningful text is passed to LLM  
- Fully automation-ready and optimized for Apify infra  
