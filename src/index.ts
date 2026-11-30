interface Env {
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  ALLOWED_ORIGINS?: string;
  INSTATUTOR_RATE_LIMITER: RateLimit;
}

type SourceType = 'text' | 'topic';
type LearningMode = 'standard' | 'quiz' | 'socratic';
type ChatRole = 'user' | 'assistant';

interface ApiError {
  error: {
    message: string;
  };
}

interface GenerationRequest {
  content: string;
  sourceType: SourceType;
  mode: LearningMode;
}

interface ChatRequest {
  conversation: Array<{ role: ChatRole; content: string }>;
  activeSession: { title: string; summary: string };
  activeConcept: { label: string; description?: string } | null;
  isShowAnswerRequest: boolean;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

const DEFAULT_ALLOWED_ORIGINS = [
  'http://localhost:4200',
  'https://itsrohitsingh.github.io'
];
const MAX_REQUEST_BYTES = 256_000;
const MAX_SOURCE_LENGTH = 100_000;
const MAX_CHAT_MESSAGES = 40;
const MAX_CHAT_LENGTH = 50_000;
const STUDY_SESSION_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    title: { type: 'STRING' },
    summary: { type: 'STRING' },
    conceptMap: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          id: { type: 'STRING' },
          label: { type: 'STRING' },
          description: { type: 'STRING' },
          children: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                id: { type: 'STRING' },
                label: { type: 'STRING' },
                description: { type: 'STRING' },
                children: {
                  type: 'ARRAY',
                  items: {
                    type: 'OBJECT',
                    properties: {
                      id: { type: 'STRING' },
                      label: { type: 'STRING' },
                      description: { type: 'STRING' }
                    },
                    required: ['id', 'label', 'description']
                  }
                }
              },
              required: ['id', 'label', 'description']
            }
          }
        },
        required: ['id', 'label', 'description']
      }
    },
    flashcards: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          id: { type: 'STRING' },
          front: { type: 'STRING' },
          back: { type: 'STRING' },
          category: { type: 'STRING' }
        },
        required: ['id', 'front', 'back', 'category']
      }
    },
    quizQuestions: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          id: { type: 'STRING' },
          question: { type: 'STRING' },
          options: {
            type: 'ARRAY',
            items: { type: 'STRING' }
          },
          correctIndex: { type: 'INTEGER' },
          explanation: { type: 'STRING' }
        },
        required: ['id', 'question', 'options', 'correctIndex', 'explanation']
      }
    }
  },
  required: ['title', 'summary', 'conceptMap', 'flashcards', 'quizQuestions']
} as const;

const STUDY_SESSION_SYSTEM_PROMPT = `You are InstaTutor, an elite educational architect specializing in cognitive science, micro-learning, and structured pedagogy.
Analyze the user's provided input ({{SOURCE_LABEL}}) and construct an interactive micro-learning study session.

You MUST respond with a single valid JSON object strictly matching this TypeScript interface without any conversational prefix or suffix:

interface StudySessionOutput {
  title: string;
  summary: string;
  conceptMap: Array<{
    id: string;
    label: string;
    description?: string;
    children?: Array<{
      id: string;
      label: string;
      description?: string;
      children?: Array<{
        id: string;
        label: string;
        description?: string;
      }>;
    }>;
  }>;
  flashcards: Array<{
    id: string;
    front: string;
    back: string;
    category: string;
  }>;
  quizQuestions: Array<{
    id: string;
    question: string;
    options: string[];
    correctIndex: number;
    explanation: string;
  }>;
}

Constraints:
- Provide 2 to 4 top-level concept nodes with 1 to 3 sub-children each.
- Generate 5 to 8 high-yield flashcards suitable for spaced repetition.
- Generate 4 to 6 rigorous multiple-choice questions with 4 options each.
- All IDs must be unique strings.
- Output ONLY valid, parseable JSON.`;

const SOCRATIC_RULES = `CRITICAL SOCRATIC RULES:
1. NEVER reveal the direct final answer or solve the problem outright.
2. Probe understanding through scaffolded hints, analogies, and guiding questions.
3. Keep responses concise, engaging, and friendly (2 to 4 sentences).
4. If the student is close, validate their partial progress and nudge them the remaining distance.
5. If the student is struggling or confused, break down the premise into a simpler sub-question.`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function allowedOrigins(env: Env): Set<string> {
  const configured = env.ALLOWED_ORIGINS
    ?.split(',')
    .map(origin => origin.trim())
    .filter(Boolean);

  return new Set(configured?.length ? configured : DEFAULT_ALLOWED_ORIGINS);
}

function corsHeaders(request: Request, env: Env): Headers {
  const headers = new Headers({
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  });
  const origin = request.headers.get('Origin');

  if (origin && allowedOrigins(env).has(origin)) {
    headers.set('Access-Control-Allow-Origin', origin);
  }

  return headers;
}

function jsonResponse(
  request: Request,
  env: Env,
  body: unknown,
  status = 200
): Response {
  const headers = corsHeaders(request, env);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  return new Response(JSON.stringify(body), { status, headers });
}

function errorResponse(
  request: Request,
  env: Env,
  status: number,
  message: string
): Response {
  const body: ApiError = { error: { message } };
  return jsonResponse(request, env, body, status);
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  const declaredLength = Number(request.headers.get('Content-Length') || 0);
  if (declaredLength > MAX_REQUEST_BYTES) {
    throw new HttpError(413, 'Request body is too large.');
  }

  const rawBody = await request.text();
  if (new TextEncoder().encode(rawBody).byteLength > MAX_REQUEST_BYTES) {
    throw new HttpError(413, 'Request body is too large.');
  }

  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    throw new HttpError(400, 'Request body must be valid JSON.');
  }

  if (!isRecord(body)) {
    throw new HttpError(400, 'Request body must be a JSON object.');
  }

  return body;
}

function validateGenerationRequest(body: Record<string, unknown>): GenerationRequest {
  const { content, sourceType, mode } = body;
  if (typeof content !== 'string' || !content.trim()) {
    throw new HttpError(400, 'Content is required.');
  }
  if (content.length > MAX_SOURCE_LENGTH) {
    throw new HttpError(413, `Content must be no more than ${MAX_SOURCE_LENGTH} characters.`);
  }
  if (sourceType !== 'text' && sourceType !== 'topic') {
    throw new HttpError(400, 'Source type must be "text" or "topic".');
  }
  if (mode !== 'standard' && mode !== 'quiz' && mode !== 'socratic') {
    throw new HttpError(400, 'Mode must be "standard", "quiz", or "socratic".');
  }

  return { content: content.trim(), sourceType, mode };
}

function validateChatRequest(body: Record<string, unknown>): ChatRequest {
  const session = body.activeSession;
  const concept = body.activeConcept;
  const messages = body.conversation;

  if (!isRecord(session)
    || typeof session.title !== 'string'
    || typeof session.summary !== 'string') {
    throw new HttpError(400, 'A valid active session is required.');
  }
  let activeConcept: ChatRequest['activeConcept'] = null;
  if (concept !== null && concept !== undefined) {
    if (!isRecord(concept) || typeof concept.label !== 'string') {
      throw new HttpError(400, 'Active concept must be an object or null.');
    }
    activeConcept = {
      label: concept.label,
      description: typeof concept.description === 'string' ? concept.description : ''
    };
  }
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > MAX_CHAT_MESSAGES) {
    throw new HttpError(400, `Conversation must contain 1 to ${MAX_CHAT_MESSAGES} messages.`);
  }

  let totalLength = 0;
  const conversation: ChatRequest['conversation'] = [];
  for (const message of messages) {
    if (!isRecord(message)
      || (message.role !== 'user' && message.role !== 'assistant')
      || typeof message.content !== 'string') {
      throw new HttpError(400, 'Each conversation message must have a valid role and content.');
    }

    totalLength += message.content.length;
    const role: ChatRole = message.role;
    conversation.push({ role, content: message.content });
  }

  if (totalLength > MAX_CHAT_LENGTH) {
    throw new HttpError(413, 'Conversation is too long.');
  }

  return {
    conversation,
    activeSession: { title: session.title, summary: session.summary },
    activeConcept,
    isShowAnswerRequest: body.isShowAnswerRequest === true
  };
}

function studySessionPrompt(input: GenerationRequest): string {
  const sourceLabel = input.sourceType === 'topic' ? 'Topic name' : 'Source text';
  const systemPrompt = STUDY_SESSION_SYSTEM_PROMPT.replace('{{SOURCE_LABEL}}', sourceLabel);
  const userPrompt = `Learning Mode: ${input.mode.toUpperCase()}
Source Input Type: ${input.sourceType.toUpperCase()}
Input Content:
"""
${input.content}
"""`;

  return `${systemPrompt}\n\n${userPrompt}`;
}

function socraticPrompt(input: ChatRequest): string {
  const conceptContext = input.activeConcept
    ? `Active Concept Context: "${input.activeConcept.label}" (${input.activeConcept.description || ''})`
    : `General Subject Context: "${input.activeSession.title}"`;
  const rules = input.isShowAnswerRequest
    ? 'The student clicked "Show Me Answer". Provide a clear, comprehensive, and illuminating explanation of the question/concept, but end with a follow-up reflection question to confirm their understanding.'
    : SOCRATIC_RULES;
  const systemPrompt = `You are the InstaTutor Socratic Tutor for "${input.activeSession.title}".
Session Summary: ${input.activeSession.summary}
${conceptContext}

${rules}

Tone: Encouraging, intellectually stimulating, rigorous yet accessible.`;
  const conversation = input.conversation
    .map(message => `${message.role.toUpperCase()}: ${message.content}`)
    .join('\n\n');

  return `${systemPrompt}\n\n${conversation}\n\nASSISTANT:`;
}

function cleanAndParseJson(text: string): unknown {
  let cleaned = text.trim();
  if (cleaned.startsWith('```json')) {
    cleaned = cleaned.replace(/^```json\s*/, '').replace(/```\s*$/, '');
  } else if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```\s*/, '').replace(/```\s*$/, '');
  }

  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    cleaned = cleaned.slice(firstBrace, lastBrace + 1);
  }

  try {
    return JSON.parse(cleaned);
  } catch {
    throw new HttpError(502, 'Gemini returned a response that was not valid JSON.');
  }
}

async function callGemini(
  prompt: string,
  env: Env,
  jsonMode: boolean
): Promise<string> {
  if (!env.GEMINI_API_KEY?.trim()) {
    throw new HttpError(503, 'The backend Gemini API key has not been configured.');
  }

  const model = env.GEMINI_MODEL?.trim() || 'gemini-4-hydrogen';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const body: Record<string, unknown> = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.4,
      maxOutputTokens: 8192
    }
  };

  if (jsonMode) {
    body.generationConfig = {
      ...(body.generationConfig as Record<string, unknown>),
      responseMimeType: 'application/json',
      responseSchema: STUDY_SESSION_RESPONSE_SCHEMA
    };
  }

  let response: Response;
  for (let attempt = 0; ; attempt++) {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': env.GEMINI_API_KEY.trim()
      },
      body: JSON.stringify(body)
    });

    if (response.ok || ![429, 500, 502, 503, 504].includes(response.status) || attempt >= 2) {
      break;
    }

    const retryAfter = Number(response.headers.get('Retry-After'));
    const delay = Number.isFinite(retryAfter) && retryAfter > 0
      ? Math.min(retryAfter * 1000, 5000)
      : 1000 * (attempt + 1);
    await new Promise(resolve => setTimeout(resolve, delay));
  }

  if (!response.ok) {
    let message = `Gemini request failed (${response.status}).`;
    try {
      const errorBody: unknown = await response.json();
      if (isRecord(errorBody)
        && isRecord(errorBody.error)
        && typeof errorBody.error.message === 'string') {
        message = errorBody.error.message;
      }
    } catch {
      // Keep the generic error when Gemini does not return JSON.
    }
    throw new HttpError(response.status === 429 ? 429 : 502, message);
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new HttpError(502, 'Gemini returned an unreadable response.');
  }

  if (!isRecord(data) || !Array.isArray(data.candidates)) {
    throw new HttpError(502, 'Gemini returned an unexpected response.');
  }
  const candidate = data.candidates[0];
  if (!isRecord(candidate)) {
    throw new HttpError(502, 'Gemini returned an empty response.');
  }
  if (candidate.finishReason === 'MAX_TOKENS') {
    throw new HttpError(502, 'Gemini response was truncated. Reduce the input length and try again.');
  }
  if (typeof candidate.finishReason === 'string' && candidate.finishReason !== 'STOP') {
    throw new HttpError(502, `Gemini stopped without a complete response (${candidate.finishReason}).`);
  }
  if (!isRecord(candidate.content) || !Array.isArray(candidate.content.parts)) {
    throw new HttpError(502, 'Gemini returned an empty response.');
  }

  const text = candidate.content.parts
    .filter(isRecord)
    .map(part => part.text)
    .find((part): part is string => typeof part === 'string');
  if (!text?.trim()) {
    throw new HttpError(502, 'Gemini returned an empty response.');
  }

  return text;
}

async function handleRequest(request: Request, env: Env): Promise<Response> {
  const cors = corsHeaders(request, env);
  const origin = request.headers.get('Origin');
  if (origin && !allowedOrigins(env).has(origin)) {
    return errorResponse(request, env, 403, 'This origin is not allowed.');
  }

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: cors });
  }

  const url = new URL(request.url);
  if (request.method === 'GET' && url.pathname === '/') {
    return jsonResponse(request, env, {
      service: 'InstaTutor API',
      status: 'ok',
      endpoints: [
        'GET /health',
        'POST /api/test',
        'POST /api/generate',
        'POST /api/chat'
      ]
    });
  }

  if (request.method === 'GET' && url.pathname === '/health') {
    return jsonResponse(request, env, { status: 'ok' });
  }

  if (request.method !== 'POST') {
    return errorResponse(request, env, 404, 'Route not found.');
  }

  try {
    if (url.pathname.startsWith('/api/')) {
      const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown';
      const { success } = await env.INSTATUTOR_RATE_LIMITER.limit({
        key: `${clientIp}:${url.pathname}`
      });
      if (!success) {
        return errorResponse(request, env, 429, 'Too many requests. Please try again in a minute.');
      }
    }

    const body = await readJson(request);

    if (url.pathname === '/api/test') {
      await callGemini('Respond with exactly this JSON: {"status":"connected"}', env, true);
      return jsonResponse(request, env, { success: true, message: 'Backend connected to Gemini.' });
    }

    if (url.pathname === '/api/generate') {
      const input = validateGenerationRequest(body);
      const rawResponse = await callGemini(studySessionPrompt(input), env, true);
      return jsonResponse(request, env, cleanAndParseJson(rawResponse));
    }

    if (url.pathname === '/api/chat') {
      const input = validateChatRequest(body);
      const content = await callGemini(socraticPrompt(input), env, false);
      return jsonResponse(request, env, {
        content: content.trim(),
        isHint: !input.isShowAnswerRequest
      });
    }

    return errorResponse(request, env, 404, 'Route not found.');
  } catch (error) {
    if (error instanceof HttpError) {
      return errorResponse(request, env, error.status, error.message);
    }
    return errorResponse(request, env, 500, 'The backend could not complete the request.');
  }
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env);
  }
};