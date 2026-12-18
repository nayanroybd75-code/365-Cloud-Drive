export type SupportedLocale = 'en';

export const LOCALES: { code: SupportedLocale; label: string }[] = [
  { code: 'en', label: 'English (Default)' },
];

const enDictionary = {
  brand: '365 Cloud Drive',
  nav: {
    dashboard: 'Dashboard',
    myFiles: 'My Files',
    sharedWithMe: 'Shared with Me',
    sharedByMe: 'Shared by Me',
    recent: 'Recent Files',
    starred: 'Starred',
    trash: 'Trash',
    telegramStorage: 'Telegram Storage',
    devices: 'Devices',
    team: 'Team & Members',
    activity: 'Activity Logs',
    billing: 'Subscription & Billing',
    settings: 'Settings',
    help: 'Help & Support',
    superAdmin: 'Super Admin',
  },
} as const;

export function getTranslations(_locale: SupportedLocale = 'en') {
  return enDictionary;
}
