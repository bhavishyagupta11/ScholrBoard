import api from './index.js';

export const aiApi = {
  /** Send a chat message and get AI response */
  chat: (message, conversationId = null, type = 'general', options = {}) =>
    api.post('/ai/chat', { message, conversationId, type }, options),

  /** Get personalized recommendations */
  getRecommendations: (options = {}) => api.get('/ai/recommendations', options),

  /** Generate a learning roadmap */
  generateRoadmap: (goal, timeframeWeeks = 12) =>
    api.post('/ai/roadmap', { goal, timeframeWeeks }),

  /** List conversation history */
  listChats: (params = {}) => {
    const query = new URLSearchParams(params).toString();
    return api.get(`/ai/chats${query ? '?' + query : ''}`);
  },

  /** Get a specific conversation */
  getChat: (id) => api.get(`/ai/chats/${id}`),

  /** Archive a conversation */
  archiveChat: (id) => api.delete(`/ai/chats/${id}`),

  /** Run AI analysis on an uploaded resume */
  analyzeResume: (analysisId) => api.post('/ai/analyze-resume', { analysisId }),

  /** Extract certificate details from an uploaded image/PDF using Gemini Vision */
  extractCertificate: (fileUrl, mimeType = 'image/jpeg', certificationId = null) =>
    api.post('/ai/extract-certificate', {
      fileUrl,
      mimeType,
      ...(certificationId ? { certificationId } : {}),
    }),
};

export default aiApi;
