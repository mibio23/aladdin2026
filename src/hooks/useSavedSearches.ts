import { useState, useCallback, useEffect } from 'react';
import { useAuth } from '@/contexts/useAuth';
import { logger } from '@/utils/silentLogger';
import { useToast } from '@/hooks/use-toast';
import { useSafeI18nWithRouter } from '@/lib/i18n/i18nContextWithRouter';

export interface SavedSearch {
  id: string;
  name: string;
  query: string;
  filters: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  user_id: string;
  notification_enabled: boolean;
  last_checked: string;
}

export interface SearchHistory {
  id: string;
  query: string;
  filters: Record<string, unknown>;
  results_count: number;
  search_time: number;
  created_at: string;
  user_id?: string;
}

export const useSavedSearches = () => {
  const { user } = useAuth();
  const { toast } = useToast();
  const { t } = useSafeI18nWithRouter();
  const [savedSearches, setSavedSearches] = useState<SavedSearch[]>([]);
  const [searchHistory, setSearchHistory] = useState<SearchHistory[]>([]);
  const [loading, setLoading] = useState(false);

  // Fetch saved searches (mock implementation until DB types are regenerated)
  const fetchSavedSearches = useCallback(async () => {
    if (!user) return;
    
    setLoading(true);
    try {
      // Mock saved searches for now
      setSavedSearches([]);
    } catch (error) {
      logger.error('Error fetching saved searches:', error);
    } finally {
      setLoading(false);
    }
  }, [user]);

  // Fetch search history
  const fetchSearchHistory = useCallback(async () => {
    setLoading(true);
    try {
      if (user) {
        // Mock for authenticated users until DB types are regenerated
        setSearchHistory([]);
      } else {
        // For non-authenticated users, use session storage
        const history = JSON.parse(sessionStorage.getItem('searchHistory') || '[]');
        setSearchHistory(history);
      }
    } catch (error) {
      logger.error('Error fetching search history:', error);
    } finally {
      setLoading(false);
    }
  }, [user]);

  // Save a search (mock implementation)
  const saveSearch = useCallback(async (
    name: string, 
    query: string, 
    filters: Record<string, unknown>,
    enableNotifications = false
  ) => {
    if (!user) {
      toast({
        title: t('auth.loginRequired'),
        description: t('auth.loginRequiredDesc'),
      });
      return false;
    }

    try {
      // Mock implementation - store in localStorage for now
      const savedSearches = JSON.parse(localStorage.getItem('savedSearches') || '[]') as SavedSearch[];
      const newSearch = {
        id: Date.now().toString(),
        name,
        query,
        filters,
        user_id: user.id,
        notification_enabled: enableNotifications,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        last_checked: new Date().toISOString()
      };
      (savedSearches as SavedSearch[]).push(newSearch as SavedSearch);
      localStorage.setItem('savedSearches', JSON.stringify(savedSearches));

      toast({
        title: t('savedSearch.saved'),
        description: t('savedSearch.savedDesc'),
      });

      setSavedSearches(savedSearches);
      return true;
    } catch (error) {
      logger.error('Error saving search:', error);
      toast({
        title: t('common.error'),
        description: t('savedSearch.saveError'),
        variant: 'destructive',
      });
      return false;
    }
  }, [user, toast, t]);

  // Delete saved search (mock implementation)
  const deleteSavedSearch = useCallback(async (id: string) => {
    if (!user) return false;

    try {
      const savedSearches = JSON.parse(localStorage.getItem('savedSearches') || '[]') as SavedSearch[];
      const filteredSearches = (savedSearches as SavedSearch[]).filter((search) => search.id !== id);
      localStorage.setItem('savedSearches', JSON.stringify(filteredSearches));

      toast({
        title: t('savedSearch.deleted'),
        description: t('savedSearch.deletedDesc'),
      });

      setSavedSearches(filteredSearches);
      return true;
    } catch (error) {
      logger.error('Error deleting saved search:', error);
      toast({
        title: t('common.error'),
        description: t('savedSearch.deleteError'),
        variant: 'destructive',
      });
      return false;
    }
  }, [user, toast, t]);

  // Add to search history
  const addToHistory = useCallback(async (
    query: string,
    filters: Record<string, unknown>,
    resultsCount: number,
    searchTime: number
  ) => {
    const historyItem = {
      query,
      filters,
      results_count: resultsCount,
      search_time: searchTime,
      created_at: new Date().toISOString(),
      user_id: user?.id
    };

    if (user) {
      try {
        // Mock implementation - store in localStorage for now  
        const history = JSON.parse(localStorage.getItem('searchHistory') || '[]');
        history.unshift({ ...historyItem, id: Date.now().toString() });
        localStorage.setItem('searchHistory', JSON.stringify(history.slice(0, 50)));
        setSearchHistory(history.slice(0, 50));
      } catch (error) {
        logger.error('Error saving search to history:', error);
      }
    } else {
      // For non-authenticated users, use session storage
      const history = JSON.parse(sessionStorage.getItem('searchHistory') || '[]');
      history.unshift({ ...historyItem, id: Date.now().toString() });
      sessionStorage.setItem('searchHistory', JSON.stringify(history.slice(0, 50)));
      setSearchHistory(history.slice(0, 50));
    }
  }, [user]);

  // Clear search history
  const clearHistory = useCallback(async () => {
    if (user) {
      try {
        localStorage.removeItem('searchHistory');
      } catch (error) {
        logger.error('Error clearing search history:', error);
      }
    } else {
      sessionStorage.removeItem('searchHistory');
    }
    setSearchHistory([]);
    toast({
      title: t('savedSearch.historyCleared'),
      description: t('savedSearch.historyClearedDesc'),
    });
  }, [user, toast, t]);

  // Initialize data on mount - load from localStorage/sessionStorage
  useEffect(() => {
    if (user) {
      const savedSearches = JSON.parse(localStorage.getItem('savedSearches') || '[]');
      setSavedSearches(savedSearches);
      const history = JSON.parse(localStorage.getItem('searchHistory') || '[]');
      setSearchHistory(history);
    } else {
      const history = JSON.parse(sessionStorage.getItem('searchHistory') || '[]');
      setSearchHistory(history);
    }
  }, [user]);

  return {
    savedSearches,
    searchHistory,
    loading,
    saveSearch,
    deleteSavedSearch,
    addToHistory,
    clearHistory,
    fetchSavedSearches,
    fetchSearchHistory
  };
};
