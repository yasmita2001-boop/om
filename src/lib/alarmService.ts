import { storage, generateUUID } from './storage';
import { ReminderItem } from '../types';
import { alarmAudio } from './alarmAudio';
import { getLocalDateString } from './dateUtils';

export interface FocusAlarm {
  id: string;
  time: string; // "HH:mm" 24-hour format
  label: string;
  ringtone: string; // 'om_namah_shivay' | 'cosmic_arp' | etc. | 'custom'
  enabled: boolean;
  days: number[]; // 0=Sun, 1=Mon, ..., 6=Sat (empty array = one-time today/tomorrow)
  snoozedUntil?: number | null;
  lastTriggeredDate?: string;
  linkedRoutineId?: string | null;
  linkedRoutineName?: string | null;
  sourceType?: 'routine' | 'manual';
  createdAt: number;
}

export interface TriggeredAlarmData {
  id: string;
  type: 'reminder' | 'focus_alarm' | 'focus_timer';
  title: string;
  subtitle?: string;
  timeStr: string;
  ringtone: string;
  originalEntity?: any;
}

const STORAGE_KEY_FOCUS_ALARMS = 'om_focus_alarms_list';
const getFocusAlarmStorageKey = (profileId = storage.getActiveProfileId()) =>
  `${STORAGE_KEY_FOCUS_ALARMS}:${profileId}`;

const isSeedAlarm = (a: any) =>
  a.id?.startsWith('default-') ||
  a.id?.startsWith('seed-') ||
  a.label === 'Morning Awakening & Routine' ||
  a.label === 'Evening Reflection & Shutdown';

class AlarmManagerService {
  private listenerCallback: ((data: TriggeredAlarmData) => void) | null = null;
  private checkInterval: any = null;
  private activeTriggered: TriggeredAlarmData | null = null;
  private cachedAlarms: FocusAlarm[] = [];
  private cacheLoaded = false;

  constructor() {
    this.initFromIdb();
    this.startBackgroundMonitor();
  }

  private async initFromIdb() {
    try {
      let alarms = await storage.getAll<FocusAlarm>('focusAlarms');
      if (alarms.length === 0) {
        alarms = this.migrateFromLocalStorage();
      }
      this.cachedAlarms = alarms.filter((a: any) => !isSeedAlarm(a));
      this.cacheLoaded = true;
      this.persistToIdb();
    } catch {
      this.cachedAlarms = this.readLocalStorageFallback();
      this.cacheLoaded = true;
    }
  }

  private migrateFromLocalStorage(): FocusAlarm[] {
    try {
      const profileId = storage.getActiveProfileId();
      const key = getFocusAlarmStorageKey(profileId);
      const stored = localStorage.getItem(key) ||
        (profileId === 'om-master-profile' ? localStorage.getItem(STORAGE_KEY_FOCUS_ALARMS) : null);
      if (stored) {
        const parsed = JSON.parse(stored);
        if (Array.isArray(parsed)) {
          localStorage.removeItem(key);
          localStorage.removeItem(STORAGE_KEY_FOCUS_ALARMS);
          return parsed;
        }
      }
    } catch {}
    return [];
  }

  private readLocalStorageFallback(): FocusAlarm[] {
    try {
      const profileId = storage.getActiveProfileId();
      const key = getFocusAlarmStorageKey(profileId);
      const stored = localStorage.getItem(key) ||
        (profileId === 'om-master-profile' ? localStorage.getItem(STORAGE_KEY_FOCUS_ALARMS) : null);
      if (stored) {
        const parsed = JSON.parse(stored);
        if (Array.isArray(parsed)) return parsed.filter((a: any) => !isSeedAlarm(a));
      }
    } catch {}
    return [];
  }

  private async persistToIdb() {
    try {
      const existing = await storage.getAll<FocusAlarm>('focusAlarms');
      const cacheIds = new Set(this.cachedAlarms.map(a => a.id));
      for (const old of existing) {
        if (!cacheIds.has(old.id)) await storage.delete('focusAlarms', old.id);
      }
      for (const alarm of this.cachedAlarms) {
        await storage.put('focusAlarms', alarm);
      }
    } catch (e) { console.error('[om] persistToIdb failed', e); }
  }

  // Subscribe to alarm triggers
  public onAlarmTrigger(cb: (data: TriggeredAlarmData) => void) {
    this.listenerCallback = cb;
  }

  // Ask for browser notification permission (must be called from a user gesture).
  public async requestNotificationPermission(): Promise<NotificationPermission> {
    try {
      if (typeof window === 'undefined' || !('Notification' in window)) return 'denied';
      if (Notification.permission === 'granted' || Notification.permission === 'denied') {
        return Notification.permission;
      }
      return await Notification.requestPermission();
    } catch {
      return 'denied';
    }
  }

  public getActiveTriggered(): TriggeredAlarmData | null {
    return this.activeTriggered;
  }

  public clearActiveAlarm(): void {
    alarmAudio.stop();
    this.activeTriggered = null;
  }

  // Focus Alarms CRUD (sync reads from cache, async writes to IDB)
  public purgeDefaultAlarms(): void {
    this.cachedAlarms = this.cachedAlarms.filter(a => !isSeedAlarm(a));
    void this.persistToIdb();
  }

  public getFocusAlarms(_profileId?: string): FocusAlarm[] {
    if (!this.cacheLoaded) return this.readLocalStorageFallback();
    return [...this.cachedAlarms];
  }

  public saveFocusAlarms(alarms: FocusAlarm[]) {
    this.cachedAlarms = alarms;
    void this.persistToIdb();
    window.dispatchEvent(new Event('om_focus_alarms_changed'));
  }

  public addFocusAlarm(alarm: Omit<FocusAlarm, 'id' | 'createdAt'>): FocusAlarm {
    const newAlarm: FocusAlarm = {
      ...alarm,
      id: generateUUID(),
      createdAt: Date.now()
    };
    this.cachedAlarms.push(newAlarm);
    void storage.put('focusAlarms', newAlarm).catch(() => {});
    window.dispatchEvent(new Event('om_focus_alarms_changed'));
    return newAlarm;
  }

  public updateFocusAlarm(id: string, updates: Partial<FocusAlarm>) {
    const idx = this.cachedAlarms.findIndex(a => a.id === id);
    if (idx !== -1) {
      this.cachedAlarms[idx] = { ...this.cachedAlarms[idx], ...updates };
      void storage.put('focusAlarms', this.cachedAlarms[idx]).catch(() => {});
      window.dispatchEvent(new Event('om_focus_alarms_changed'));
    }
  }

  public deleteFocusAlarm(id: string) {
    this.cachedAlarms = this.cachedAlarms.filter(a => a.id !== id);
    void storage.delete('focusAlarms', id).catch(() => {});
    window.dispatchEvent(new Event('om_focus_alarms_changed'));
  }

  // Trigger an immediate alarm event
  public triggerAlarm(data: TriggeredAlarmData) {
    this.activeTriggered = data;
    alarmAudio.startAlarmLoop(data.ringtone);

    // Browser Notification if permitted
    try {
      if (typeof window !== 'undefined' && 'Notification' in window && Notification.permission === 'granted') {
        new Notification(`Alarm: ${data.title}`, {
          body: data.subtitle || `Time: ${data.timeStr}`,
          icon: './pwa-192x192.png'
        });
      }
    } catch {}

    if (this.listenerCallback) {
      this.listenerCallback(data);
    }
  }

  // Dismiss currently ringing alarm
  public async dismissAlarm(data?: TriggeredAlarmData) {
    const target = data || this.activeTriggered;
    alarmAudio.stop();
    this.activeTriggered = null;

    if (!target) return;

    const todayStr = getLocalDateString();

    if (target.type === 'focus_alarm') {
      const alarms = this.getFocusAlarms();
      const alarm = alarms.find(a => a.id === target.id);
      if (alarm) {
        alarm.lastTriggeredDate = todayStr;
        alarm.snoozedUntil = null;
        // If one-time alarm (no repeat days), turn it off
        if (!alarm.days || alarm.days.length === 0) {
          alarm.enabled = false;
        }
        this.saveFocusAlarms(alarms);
      }
    } else if (target.type === 'reminder') {
      try {
        const rems = await storage.getAll<ReminderItem>('reminders');
        const rem = rems.find(r => r.id === target.id);
        if (rem) {
          rem.lastNotifiedAt = Date.now();
          rem.status = 'done';
          rem.updatedAt = Date.now();
          await storage.put('reminders', rem);
        }
      } catch (e) {
        console.error('Failed updating reminder on dismiss', e);
      }
    }
  }

  // Snooze alarm by X minutes (default 5 minutes)
  public async snoozeAlarm(minutes: number = 5, data?: TriggeredAlarmData) {
    const target = data || this.activeTriggered;
    alarmAudio.stop();
    this.activeTriggered = null;

    if (!target) return;

    const snoozeTargetTime = Date.now() + minutes * 60 * 1000;

    if (target.type === 'focus_alarm') {
      const alarms = this.getFocusAlarms();
      const alarm = alarms.find(a => a.id === target.id);
      if (alarm) {
        alarm.snoozedUntil = snoozeTargetTime;
        this.saveFocusAlarms(alarms);
      }
    } else if (target.type === 'reminder') {
      try {
        const rems = await storage.getAll<ReminderItem>('reminders');
        const rem = rems.find(r => r.id === target.id);
        if (rem) {
          // Push dueAt forward by snooze minutes
          const snoozedDate = new Date(snoozeTargetTime);
          const yyyy = snoozedDate.getFullYear();
          const mm = String(snoozedDate.getMonth() + 1).padStart(2, '0');
          const dd = String(snoozedDate.getDate()).padStart(2, '0');
          const hh = String(snoozedDate.getHours()).padStart(2, '0');
          const min = String(snoozedDate.getMinutes()).padStart(2, '0');
          rem.dueAt = `${yyyy}-${mm}-${dd}T${hh}:${min}`;
          rem.updatedAt = Date.now();
          await storage.put('reminders', rem);
        }
      } catch {}
    }
  }

  private startBackgroundMonitor() {
    if (this.checkInterval) {
      clearTimeout(this.checkInterval);
      this.checkInterval = null;
    }

    const scheduleNext = () => {
      this.checkInterval = setTimeout(() => {
        void this.evaluateAlarms().finally(scheduleNext);
      }, 20000);
    };
    scheduleNext();

    // Web Locks keepalive: holding a lock prevents the browser from fully throttling this tab
    if (typeof navigator !== 'undefined' && navigator.locks) {
      navigator.locks.request('om-alarm-keepalive', { mode: 'shared' }, () =>
        new Promise<void>(() => {})
      ).catch(() => {});
    }

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) void this.evaluateAlarms();
      });
    }
  }

  private async isQuietHoursNow(): Promise<boolean> {
    try {
      const appSettings = await storage.getSingleton<{ notificationsEnabled?: boolean; quietHoursStart?: string; quietHoursEnd?: string }>('appSettings');
      if (!appSettings) return false;
      if (appSettings.notificationsEnabled === false) return true; // notifications fully disabled
      const start = appSettings.quietHoursStart || '22:00';
      const end = appSettings.quietHoursEnd || '07:00';
      const now = new Date();
      const currentMins = now.getHours() * 60 + now.getMinutes();
      const [sh, sm] = start.split(':').map(Number);
      const [eh, em] = end.split(':').map(Number);
      const startMins = sh * 60 + sm;
      const endMins = eh * 60 + em;
      // Handle overnight span (e.g. 22:00 → 07:00)
      if (startMins > endMins) {
        return currentMins >= startMins || currentMins < endMins;
      }
      return currentMins >= startMins && currentMins < endMins;
    } catch {
      return false;
    }
  }

  private async evaluateAlarms() {
    if (this.activeTriggered) {
      // An alarm is currently ringing, don't trigger another over it
      return;
    }

    // Respect quiet hours and global notifications toggle
    if (await this.isQuietHoursNow()) return;

    const now = new Date();
    const currentDay = now.getDay(); // 0 to 6
    const todayStr = getLocalDateString(now);
    const currentH = String(now.getHours()).padStart(2, '0');
    const currentM = String(now.getMinutes()).padStart(2, '0');
    const currentTimeStr = `${currentH}:${currentM}`; // "HH:mm"
    const nowTimeMs = now.getTime();

    // 1. Check Focus Alarms
    const focusAlarms = this.getFocusAlarms();
    for (const alarm of focusAlarms) {
      if (!alarm.enabled) continue;

      // Check if snoozed
      if (alarm.snoozedUntil) {
        if (nowTimeMs >= alarm.snoozedUntil) {
          alarm.snoozedUntil = null;
          this.saveFocusAlarms(focusAlarms);
          this.triggerAlarm({
            id: alarm.id,
            type: 'focus_alarm',
            title: alarm.label || 'Focus Alarm',
            subtitle: `Snoozed alarm ringing (${currentTimeStr})`,
            timeStr: currentTimeStr,
            ringtone: alarm.ringtone || alarmAudio.getDefaultRingtoneId(),
            originalEntity: alarm
          });
          return;
        }
        continue;
      }

      // Check standard schedule (with a short catch-up window after tab throttling/sleep)
      const matchesDay = !alarm.days || alarm.days.length === 0 || alarm.days.includes(currentDay);
      const [alarmHour, alarmMinute] = String(alarm.time || '').split(':').map(Number);
      const nowMinutes = now.getHours() * 60 + now.getMinutes();
      const alarmMinutes = alarmHour * 60 + alarmMinute;
      const isDue = Number.isFinite(alarmMinutes) &&
        nowMinutes >= alarmMinutes &&
        nowMinutes - alarmMinutes <= 30;
      const notTriggeredToday = alarm.lastTriggeredDate !== todayStr;

      if (matchesDay && isDue && notTriggeredToday) {
        this.triggerAlarm({
          id: alarm.id,
          type: 'focus_alarm',
          title: alarm.label || 'Focus Alarm',
          subtitle: `Scheduled for ${alarm.time}`,
          timeStr: alarm.time,
          ringtone: alarm.ringtone || alarmAudio.getDefaultRingtoneId(),
          originalEntity: alarm
        });
        return;
      }
    }

    // 2. Check Database Reminders with alarms enabled
    try {
      const [reminders, tasks] = await Promise.all([
        storage.getAll<ReminderItem>('reminders'),
        storage.getAll<{ id: string; done?: boolean; status?: string }>('tasks')
      ]);
      const doneTaskIds = new Set(
        tasks.filter(task => task.done || task.status === 'done').map(task => task.id)
      );
      for (const rem of reminders) {
        if (rem.status === 'done') continue;
        if (rem.alarmEnabled === false) continue;
        if (!rem.dueAt) continue;
        // Never ring for a reminder whose linked task is already complete.
        if (rem.linkedType === 'task' && rem.linkedId && doneTaskIds.has(rem.linkedId)) continue;

        // Parse rem.dueAt (format could be "YYYY-MM-DDTHH:mm" or "YYYY-MM-DD HH:mm")
        const dueStr = rem.dueAt.replace(' ', 'T');
        const dueDate = new Date(dueStr);

        if (isNaN(dueDate.getTime())) continue;

        const timeDiffMs = nowTimeMs - dueDate.getTime();
        const justDue = timeDiffMs >= 0 && timeDiffMs < 1800000;
        const recentlyNotified = rem.lastNotifiedAt && (nowTimeMs - rem.lastNotifiedAt < 1800000);

        if (justDue && !recentlyNotified) {
          const remTimeStr = dueStr.includes('T') ? dueStr.split('T')[1].slice(0, 5) : currentTimeStr;
          const assignedRingtone = (rem as any).ringtone || alarmAudio.getDefaultRingtoneId();

          this.triggerAlarm({
            id: rem.id,
            type: 'reminder',
            title: rem.title || 'Reminder Alert',
            subtitle: `Scheduled for ${rem.dueAt}`,
            timeStr: remTimeStr,
            ringtone: assignedRingtone,
            originalEntity: rem
          });
          return;
        }
      }
    } catch (e) { console.error('[om] evaluateAlarms reminder check failed', e); }
  }
}

export const alarmService = new AlarmManagerService();
