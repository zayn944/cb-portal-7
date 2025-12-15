
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { SavedReport, DisputeRecord, CloudConfig } from '../types';

const STORAGE_KEY = 'dispute_delta_history_v1';
const BACKUP_KEY = 'dispute_delta_history_backup_v1';
const CLOUD_CONFIG_KEY = 'dispute_delta_cloud_config';

// Safety declaration
declare const process: any;

// Helper to generate ID if crypto is not available
const generateId = () => {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return Date.now().toString(36) + Math.random().toString(36).substr(2);
};

// --- CLIENT MANAGEMENT ---

let supabaseInstance: SupabaseClient | null = null;
let currentConfigStr = '';

// Helper to get environment variables
const getEnv = (key: string) => {
  try {
    // @ts-ignore
    if (typeof import.meta !== 'undefined' && import.meta.env) return import.meta.env[key];
  } catch(e) {}
  try {
    if (typeof process !== 'undefined' && process.env) return process.env[key];
  } catch(e) {}
  return '';
};

const getSystemConfig = (): CloudConfig | null => {
  const url = getEnv('VITE_SUPABASE_URL');
  const key = getEnv('VITE_SUPABASE_KEY');

  if (url && key) {
    return {
      url,
      key,
      tableName: 'disputes',
      enabled: true,
      isSystemConfig: true
    };
  }
  return null;
};

export const getCloudConfig = (): CloudConfig | null => {
  // 1. Check System Config (Env Vars) - Priority
  const systemConfig = getSystemConfig();
  if (systemConfig) return systemConfig;

  // 2. Check Local Storage (Manual User Config)
  try {
    const raw = localStorage.getItem(CLOUD_CONFIG_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    return null;
  }
};

const getSupabaseClient = (): SupabaseClient | null => {
  const config = getCloudConfig();
  if (!config || !config.enabled) return null;

  // If config changed or client doesn't exist, create it
  const configStr = `${config.url}|${config.key}`;
  if (!supabaseInstance || currentConfigStr !== configStr) {
    try {
      supabaseInstance = createClient(config.url, config.key);
      currentConfigStr = configStr;
    } catch (e) {
      console.error("Failed to initialize Supabase client", e);
      return null;
    }
  }
  return supabaseInstance;
};

// --- SUBSCRIPTIONS (REALTIME) ---

export const subscribeToHistory = (callback: () => void) => {
  const client = getSupabaseClient();
  const config = getCloudConfig();
  
  if (!client || !config) return () => {};

  console.log("Subscribing to Realtime changes on:", config.tableName);

  const channel = client
    .channel('public:disputes')
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: config.tableName },
      (payload) => {
        console.log("Realtime update received!", payload);
        callback();
      }
    )
    .subscribe((status) => {
      if (status === 'SUBSCRIBED') {
        console.log('Successfully subscribed to database changes');
      }
    });

  return () => {
    console.log("Unsubscribing from Realtime");
    client.removeChannel(channel);
  };
};

export const saveCloudConfig = (config: CloudConfig) => {
  localStorage.setItem(CLOUD_CONFIG_KEY, JSON.stringify(config));
  // Reset client so it recreates with new keys next time
  supabaseInstance = null;
  currentConfigStr = '';
  window.dispatchEvent(new Event('storage'));
};

export const clearCloudConfig = () => {
  localStorage.removeItem(CLOUD_CONFIG_KEY);
  supabaseInstance = null;
  currentConfigStr = '';
  window.dispatchEvent(new Event('storage'));
};

// --- CORE DATA OPERATIONS ---

export const saveReport = async (
  name: string,
  baseFileName: string,
  newFileName: string,
  anomalies: DisputeRecord[],
  aiAnalysis: string | null
): Promise<SavedReport | null> => {
  
  // Calculate basic stats
  const totalValue = anomalies.reduce((acc, curr) => {
    const val = Number(String(curr.transactionAmount).replace(/[^0-9.-]+/g, ""));
    return acc + (isNaN(val) ? 0 : val);
  }, 0);

  // SANITIZATION
  const cleanAnomalies = anomalies.map(record => ({
    cycle: String(record.cycle || ''),
    merchant: String(record.merchant || ''),
    dueDate: String(record.dueDate || ''),
    caseReference: String(record.caseReference || ''),
    reasonCode: String(record.reasonCode || ''),
    reasonCategory: String(record.reasonCategory || ''),
    transactionDate: String(record.transactionDate || ''),
    transactionAmount: record.transactionAmount,
    datePost: String(record.datePost || ''),
    disputeAmount: record.disputeAmount,
    cardLast4: String(record.cardLast4 || ''),
    opayoMatch: record.opayoMatch || 'N/A',
    opayoReference: String(record.opayoReference || ''),
    bookingAddress: String(record.bookingAddress || ''),
    transAddress: String(record.transAddress || ''),
    penairMatch: record.penairMatch || 'N/A',
    folderNumber: String(record.folderNumber || ''),
    travelDate: String(record.travelDate || ''),
    origin: String(record.origin || ''),
    destination: String(record.destination || ''),
    airlineCode: String(record.airlineCode || ''),
    invoiceDate: String(record.invoiceDate || ''),
    returnDate: String(record.returnDate || ''),
    emailId: String(record.emailId || '')
  }));

  const newReport: SavedReport = {
    id: generateId(),
    timestamp: Date.now(),
    name: name || `Analysis ${new Date().toLocaleDateString()}`,
    baseFileName,
    newFileName,
    anomalies: cleanAnomalies,
    aiAnalysis: null, 
    summaryStats: {
      count: cleanAnomalies.length,
      totalValue
    }
  };

  const client = getSupabaseClient();
  const config = getCloudConfig();

  // CLOUD SAVE
  if (client && config) {
    try {
      const { error } = await client
        .from(config.tableName)
        .upsert({
          id: newReport.id,
          doc: newReport,
          created_at: newReport.timestamp
        });

      if (error) throw error;
      return newReport;
    } catch (e) {
      console.error("Cloud save failed, falling back to local", e);
    }
  }

  // LOCAL SAVE (Classic)
  let existing = getSavedLocalReports();
  let currentList = [newReport, ...existing];
  
  const MAX_ITEMS = 50;
  if (currentList.length > MAX_ITEMS) {
    currentList = currentList.slice(0, MAX_ITEMS);
  }

  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(currentList));
    return newReport;
  } catch (e) {
    console.warn("Local storage full", e);
    return null;
  }
};

// Internal local getter
const getSavedLocalReports = (): SavedReport[] => {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    return JSON.parse(raw);
  } catch (e) {
    return [];
  }
};

export const getSavedReports = async (): Promise<SavedReport[]> => {
  const client = getSupabaseClient();
  const config = getCloudConfig();
  
  // CLOUD FETCH
  if (client && config) {
    try {
      const { data, error } = await client
        .from(config.tableName)
        .select('doc')
        .order('created_at', { ascending: false });
      
      if (error) throw error;

      if (data) {
        return data.map((r: any) => r.doc);
      }
    } catch (e) {
      console.error("Cloud fetch failed", e);
    }
  }

  // LOCAL FETCH
  return getSavedLocalReports();
};

export const deleteReport = async (id: string): Promise<SavedReport[]> => {
  const client = getSupabaseClient();
  const config = getCloudConfig();

  if (client && config) {
    try {
      await client
        .from(config.tableName)
        .delete()
        .eq('id', id);
      
      return getSavedReports();
    } catch (e) {
      console.error("Cloud delete failed", e);
    }
  }

  const reports = getSavedLocalReports();
  const updated = reports.filter(r => r.id !== id);
  localStorage.setItem(STORAGE_KEY, JSON.stringify(updated));
  return updated;
};

export const renameReport = async (id: string, newName: string): Promise<SavedReport[]> => {
  const reports = await getSavedReports(); 
  const report = reports.find(r => r.id === id);
  
  if (report) {
    report.name = newName;
    const client = getSupabaseClient();
    const config = getCloudConfig();

    if (client && config) {
       await client
         .from(config.tableName)
         .update({ doc: report })
         .eq('id', id);
       
       return getSavedReports();
    } else {
       // Local
       const localReports = getSavedLocalReports();
       const updated = localReports.map(r => r.id === id ? { ...r, name: newName } : r);
       localStorage.setItem(STORAGE_KEY, JSON.stringify(updated));
       return updated;
    }
  }
  return reports;
};

export const clearAllReports = async (): Promise<SavedReport[]> => {
  const config = getCloudConfig();
  if (config && config.enabled) {
     return [];
  }

  // Backup Local
  try {
    const currentData = localStorage.getItem(STORAGE_KEY);
    if (currentData) {
      localStorage.setItem(BACKUP_KEY, currentData);
    }
  } catch (e) {}

  localStorage.removeItem(STORAGE_KEY);
  return [];
};

export const restoreBackup = (): SavedReport[] => {
  try {
    const backup = localStorage.getItem(BACKUP_KEY);
    if (backup) {
      localStorage.setItem(STORAGE_KEY, backup);
      return JSON.parse(backup);
    }
  } catch (e) {}
  return [];
};

export const checkBackupExists = (): boolean => {
  return !!localStorage.getItem(BACKUP_KEY);
};

export const exportHistoryToJson = (): string => {
  const data = getSavedLocalReports(); // Export only local for safety
  return JSON.stringify(data, null, 2);
};

export const mergeExternalHistory = (jsonStr: string): SavedReport[] => {
  try {
    const imported: SavedReport[] = JSON.parse(jsonStr);
    if (!Array.isArray(imported)) throw new Error("Invalid format");

    const current = getSavedLocalReports();
    const currentIds = new Set(current.map(r => r.id));
    
    const merged = [...current];
    imported.forEach(report => {
      if (report.id && report.anomalies && !currentIds.has(report.id)) {
        merged.push(report);
      }
    });
    merged.sort((a, b) => b.timestamp - a.timestamp);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(merged));
    return merged;
  } catch (e) {
    throw e;
  }
};
