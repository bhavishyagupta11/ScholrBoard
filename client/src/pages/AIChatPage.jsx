/**
 * AIChatPage.jsx — AI Coach Chat Interface
 */
import { useState, useEffect, useRef } from 'react';
import { Send, Bot, User, Loader2, Sparkles, AlertCircle, RotateCcw } from 'lucide-react';
import aiApi from '../api/ai.api.js';
import { useProfile } from '../contexts/ProfileContext.jsx';
import ReactMarkdown from 'react-markdown';

const QUICK_ACTIONS = [
  'What skills should I learn next?',
  'Generate a 3-month roadmap for Full Stack Web Dev.',
  'Analyze my current GPA and activities.',
  'How can I improve my resume?',
];

export function AIChatPage() {
  const { profile } = useProfile();

  const buildGreetingText = (name) =>
    `Hello${name ? ` ${name}` : ''}! I am your ScholrMind AI Coach. I can help you analyze your academic progress, recommend activities, suggest learning roadmaps, or provide career advice based on your profile. What would you like to focus on today?`;

  const [messages, setMessages] = useState([
    { id: 'greeting', role: 'ai', text: buildGreetingText(profile?.name) },
  ]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [conversationId, setConversationId] = useState(null);
  const [error, setError] = useState(null);
  const [lastFailedPrompt, setLastFailedPrompt] = useState(null);

  const messagesEndRef = useRef(null);
  const inFlightRef = useRef(false);
  const abortRef = useRef(null);

  // Only personalize initial greeting without wiping active conversation history on profile re-fetch
  useEffect(() => {
    const greetingText = buildGreetingText(profile?.name);
    setMessages((prev) => {
      if (prev.length === 0) return [{ id: 'greeting', role: 'ai', text: greetingText }];
      if (prev.length === 1 && prev[0].id === 'greeting') {
        return [{ id: 'greeting', role: 'ai', text: greetingText }];
      }
      return prev;
    });
  }, [profile?.name]);

  useEffect(() => () => abortRef.current?.abort(), []);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, loading]);

  const submitPrompt = async (rawText, { clearInput = false, isRetry = false } = {}) => {
    const promptText = String(rawText || '').trim();
    if (!promptText || inFlightRef.current) return;

    inFlightRef.current = true;
    const controller = new AbortController();
    abortRef.current = controller;

    if (clearInput) setInput('');
    if (!isRetry) {
      setMessages((prev) => [...prev, { id: `user-${Date.now()}`, role: 'user', text: promptText }]);
    }

    setLoading(true);
    setError(null);
    setLastFailedPrompt(null);

    try {
      const res = await aiApi.chat(promptText, conversationId, 'general', { signal: controller.signal });
      if (controller.signal.aborted) return;

      if (res.conversationId && !conversationId) {
        setConversationId(res.conversationId);
      }

      setMessages((prev) => [
        ...prev,
        {
          id: `ai-${Date.now()}`,
          role: 'ai',
          text: res.response,
          degraded: Boolean(res.degraded),
          modelUsed: res.modelUsed,
        },
      ]);
      setLastFailedPrompt(null);
    } catch (err) {
      if (err?.name === 'AbortError' || controller.signal.aborted) return;
      console.error(err);
      const msg = err?.message || 'Failed to get response from AI. Please try again.';
      const sessionExpired = msg.includes('Conversation not found');
      setError(sessionExpired ? 'Chat session expired. Retrying will start a new conversation.' : msg);
      if (sessionExpired) {
        setConversationId(null);
      }
      setLastFailedPrompt(promptText);
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      inFlightRef.current = false;
      setLoading(false);
    }
  };

  const handleSend = (e) => {
    e.preventDefault();
    submitPrompt(input, { clearInput: true, isRetry: false });
  };

  const handleQuickAction = (text) => {
    submitPrompt(text, { clearInput: false, isRetry: false });
  };

  const handleRetry = () => {
    if (!lastFailedPrompt || inFlightRef.current) return;
    submitPrompt(lastFailedPrompt, { clearInput: false, isRetry: true });
  };

  const handleNewChat = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    inFlightRef.current = false;
    setLoading(false);
    setConversationId(null);
    setError(null);
    setLastFailedPrompt(null);
    setMessages([{ id: 'greeting', role: 'ai', text: buildGreetingText(profile?.name) }]);
  };

  return (
    <div className="flex flex-col h-[calc(100vh-6rem)] md:h-[calc(100vh-8rem)]">
      {/* Header */}
      <div className="mb-4 flex items-center justify-between gap-3">
        <div>
          <h1 className="text-3xl font-bold flex items-center gap-2" style={{ color: 'var(--text-primary)' }}>
            <Sparkles className="text-blue-500" /> AI Coach
          </h1>
          <p className="mt-1" style={{ color: 'var(--text-secondary)' }}>Personalized academic and career guidance</p>
        </div>
        {(conversationId || messages.length > 1) && (
          <button
            type="button"
            onClick={handleNewChat}
            className="text-xs px-3 py-1.5 rounded-lg border flex items-center gap-1.5 hover:bg-white/5 transition-colors cursor-pointer"
            style={{ borderColor: 'var(--border-color)', color: 'var(--text-secondary)' }}
          >
            <RotateCcw size={14} /> New Chat
          </button>
        )}
      </div>

      {error && (
        <div role="alert" className="flex items-center justify-between gap-3 p-3 mb-4 rounded-lg text-sm shrink-0" style={{ background: 'rgba(239,68,68,0.15)', color: 'var(--danger-color)', border: '1px solid var(--danger-color)' }}>
          <div className="flex items-center gap-2">
            <AlertCircle size={16} className="shrink-0" /> <span>{error}</span>
          </div>
          {lastFailedPrompt && (
            <button
              type="button"
              onClick={handleRetry}
              disabled={loading}
              className="text-xs px-2.5 py-1 rounded font-semibold underline cursor-pointer hover:opacity-80 shrink-0"
              style={{ color: 'var(--danger-color)' }}
            >
              Retry prompt
            </button>
          )}
        </div>
      )}

      {/* Chat Area */}
      <div className="flex-1 card p-0 flex flex-col overflow-hidden gpu-accelerated">
        {/* Messages */}
        <div className="flex-1 overflow-y-auto p-4 md:p-6 space-y-6 custom-scrollbar">
          {messages.map((msg, idx) => (
            <div key={msg.id || idx} className={`flex gap-4 ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}>
              {msg.role === 'ai' && (
                <div className="w-8 h-8 rounded-full flex items-center justify-center shrink-0 mt-1" style={{ background: 'var(--primary-blue)', color: '#fff' }}>
                  <Bot size={18} />
                </div>
              )}
              
              <div 
                className={`max-w-[85%] md:max-w-[75%] rounded-2xl p-4 ${
                  msg.role === 'user' 
                    ? 'bg-blue-600 text-white rounded-tr-sm' 
                    : 'rounded-tl-sm'
                }`}
                style={msg.role === 'ai' ? { background: 'var(--bg-medium)', color: 'var(--text-primary)' } : {}}
              >
                {msg.role === 'ai' ? (
                  <div className="prose prose-sm md:prose-base prose-invert max-w-none">
                    {msg.degraded && (
                      <p className="text-xs mb-2 opacity-80 not-prose" style={{ color: 'var(--text-secondary)' }}>
                        Note: response was generated in a limited mode (AI service may be busy or misconfigured).
                      </p>
                    )}
                    <ReactMarkdown>{msg.text}</ReactMarkdown>
                  </div>
                ) : (
                  <div className="text-sm md:text-base whitespace-pre-wrap">{msg.text}</div>
                )}
              </div>

              {msg.role === 'user' && (
                <div className="w-8 h-8 rounded-full flex items-center justify-center shrink-0 mt-1" style={{ background: 'var(--surface-card)', border: '1px solid var(--border-color)', color: 'var(--text-secondary)' }}>
                  <User size={18} />
                </div>
              )}
            </div>
          ))}
          
          {loading && (
            <div className="flex gap-4 justify-start">
              <div className="w-8 h-8 rounded-full flex items-center justify-center shrink-0 mt-1" style={{ background: 'var(--primary-blue)', color: '#fff' }}>
                <Bot size={18} />
              </div>
              <div className="max-w-[85%] rounded-2xl rounded-tl-sm p-4 flex items-center gap-2" style={{ background: 'var(--bg-medium)', color: 'var(--text-primary)' }}>
                <Loader2 size={16} className="animate-spin text-blue-500" />
                <span className="text-sm subtle">Analyzing profile and generating response...</span>
              </div>
            </div>
          )}
          <div ref={messagesEndRef} />
        </div>

        {/* Quick Actions (only show if no user messages yet) */}
        {messages.length === 1 && (
          <div className="p-4 border-t flex flex-wrap gap-2 shrink-0" style={{ borderColor: 'var(--border-color)', background: 'var(--surface-card)' }}>
            {QUICK_ACTIONS.map(action => (
              <button
                key={action}
                type="button"
                onClick={() => handleQuickAction(action)}
                disabled={loading}
                className="text-xs px-3 py-1.5 rounded-full border hover:bg-white/5 transition-colors disabled:opacity-50"
                style={{ borderColor: 'var(--primary-blue)', color: 'var(--primary-blue)' }}
              >
                {action}
              </button>
            ))}
          </div>
        )}

        {/* Input Form */}
        <div className="p-4 border-t shrink-0" style={{ borderColor: 'var(--border-color)', background: 'var(--bg-dark)' }}>
          <form onSubmit={handleSend} className="relative flex items-center">
            <input 
              type="text" 
              value={input}
              onChange={e => setInput(e.target.value)}
              placeholder="Ask your AI coach anything..." 
              className="w-full input-dark pl-4 pr-12 py-3 rounded-xl border border-gray-700/50 focus:border-blue-500/50 bg-gray-900/50 transition-colors"
              disabled={loading}
            />
            <button 
              type="submit" 
              disabled={!input.trim() || loading}
              className="absolute right-2 p-2 rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50 disabled:hover:bg-blue-600 transition-colors"
            >
              <Send size={16} />
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
