import { useState, useEffect, useRef } from 'react';
import { useProfile } from '../contexts/ProfileContext.jsx';
import developerSyncApi from '../api/developerSync.api.js';
import { sanitizeSyncMessage } from '../utils/syncMessage.js';

const FULL_COOLDOWN_MS = 15 * 60 * 1000;
const PARTIAL_COOLDOWN_MS = 60 * 1000;

export function usePlatformSync() {
  const { profile, refreshProfile } = useProfile();
  const [syncing, setSyncing] = useState(null);
  const [error, setError] = useState(null);
  const [cooldowns, setCooldowns] = useState({ github: 0, leetcode: 0, codeforces: 0, all: 0 });

  const intervalRef = useRef(null);

  // Extract raw timestamps to avoid depending on the entire profile object reference
  const githubSyncTime = profile?.codingStats?.githubLastSyncedAt;
  const leetcodeSyncTime = profile?.codingStats?.leetcodeLastSyncedAt;
  const codeforcesSyncTime = profile?.codingStats?.codeforcesLastSyncedAt;
  const allSyncTime = profile?.codingStats?.lastAllSyncedAt || profile?.codingStats?.lastSyncedAt;
  const isGithubPartial = profile?.platformSyncStates?.github?.syncStatus === 'PARTIAL';

  const calculateSeconds = (timeStr, cooldownMs = FULL_COOLDOWN_MS) => {
    if (!timeStr) return 0;
    const elapsed = Date.now() - new Date(timeStr).getTime();
    return elapsed < cooldownMs ? Math.ceil((cooldownMs - elapsed) / 1000) : 0;
  };

  // Recalculate cooldowns when sync timestamps change
  useEffect(() => {
    const initialGithub = calculateSeconds(
      githubSyncTime,
      isGithubPartial ? PARTIAL_COOLDOWN_MS : FULL_COOLDOWN_MS
    );
    const initialLeetcode = calculateSeconds(leetcodeSyncTime);
    const initialCodeforces = calculateSeconds(codeforcesSyncTime);
    const initialAll = calculateSeconds(allSyncTime);

    setCooldowns({
      github: initialGithub,
      leetcode: initialLeetcode,
      codeforces: initialCodeforces,
      all: initialAll
    });
  }, [githubSyncTime, leetcodeSyncTime, codeforcesSyncTime, allSyncTime, isGithubPartial]);

  const hasActiveCooldown = cooldowns.github > 0 || cooldowns.leetcode > 0 || cooldowns.codeforces > 0 || cooldowns.all > 0;

  // Handle countdown ticking
  useEffect(() => {
    if (hasActiveCooldown) {
      if (!intervalRef.current) {
        intervalRef.current = setInterval(() => {
          setCooldowns(prev => {
            const next = {
              github: Math.max(0, prev.github - 1),
              leetcode: Math.max(0, prev.leetcode - 1),
              codeforces: Math.max(0, prev.codeforces - 1),
              all: Math.max(0, prev.all - 1)
            };

            const stillActive = next.github > 0 || next.leetcode > 0 || next.codeforces > 0 || next.all > 0;
            if (!stillActive && intervalRef.current) {
              clearInterval(intervalRef.current);
              intervalRef.current = null;
            }
            return next;
          });
        }, 1000);
      }
    } else {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
    }
  }, [hasActiveCooldown]);

  // Clean up timer on unmount
  useEffect(() => {
    return () => {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
      }
    };
  }, []);

  const handleSync = async (platformKey, apiCall) => {
    if (syncing) return;
    setSyncing(platformKey);
    setError(null);
    try {
      const res = await apiCall();
      if (res.cooldown) {
        // Intercept cooldown payload (HTTP 200)
        const match = res.message?.match(/in (\d+) seconds/);
        const secs = match ? parseInt(match[1], 10) : 900;
        setCooldowns(prev => ({ ...prev, [platformKey]: secs }));
      }
    } catch (err) {
      if (err.status === 409) {
        setError('Sync operation is already in progress. Please wait a few minutes.');
      } else if (err.status === 429) {
        setError(sanitizeSyncMessage(err.message) || 'GitHub API rate limit or temporary throttling is active.');
      } else {
        setError(sanitizeSyncMessage(err.message) || 'Sync failed');
      }
    } finally {
      await refreshProfile().catch(() => {});
      setSyncing(null);
    }
  };

  return {
    syncGithub: () => handleSync('github', developerSyncApi.syncGithub),
    syncLeetcode: () => handleSync('leetcode', developerSyncApi.syncLeetcode),
    syncCodeforces: () => handleSync('codeforces', developerSyncApi.syncCodeforces),
    syncAll: () => handleSync('all', developerSyncApi.syncAll),
    cooldowns,
    syncing,
    error,
    setError
  };
}
