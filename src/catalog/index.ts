type AgentNotificationSupport =
  | {
      readonly supportsNotifications: true
      readonly notificationInstallationCommands: readonly string[]
    }
  | {
      readonly supportsNotifications: false
      readonly notificationInstallationCommands?: never
    }

type SkillInstallationTarget = 'claude-code' | 'codex'

export type PackagedAgent = {
  readonly home: {
    readonly volumeName: string
    readonly target: string
  }
  readonly installation: {
    readonly url: string
    readonly shell: 'bash' | 'sh'
    readonly preInstallCommands?: readonly string[]
  }
  readonly skillInstallationTarget?: SkillInstallationTarget
} & AgentNotificationSupport

export interface NodeRuntimeRecipe {
  readonly releaseLine: string
  readonly version: string
  readonly runtimeRoot: string
  readonly distributionBaseUrl: string
  readonly trustedReleaseKeys: readonly string[]
}

const NODE_RELEASE_KEYS = [
  '5BE8A3F6C8A5C01D106C0AD820B1A390B168D356',
  'DD792F5973C6DE52C432CBDAC77ABFA00DDBF2B7',
  'CC68F5A3106FF448322E48ED27F5E38D5B0A215F',
  '8FCCA13FEF1D0C2E91008E09770F7A9A5AE15600',
  '890C08DB8579162FEE0DF9DB8BEAB4DFCF555EF4',
  'C82FA3AE1CBEDC6BE46B9360C43CEC45C17AB93C',
  '108F52B48DB57BB0CC439B2997B01419BD92F80A',
  'A363A499291CBBC940DD62E41F10027AF002F8B0',
  '655F3B5C1FB3FA8D1A0CA6BDE4A7D232B936D2FD',
]

export const PACKAGED_NODE_RECIPES: Readonly<Record<string, NodeRuntimeRecipe>> = {
  '22': {
    releaseLine: '22',
    version: '22.23.5',
    runtimeRoot: '/opt/devbox/runtimes/node/22',
    distributionBaseUrl: 'https://nodejs.org/dist',
    trustedReleaseKeys: NODE_RELEASE_KEYS,
  },
  '24': {
    releaseLine: '24',
    version: '24.22.3',
    runtimeRoot: '/opt/devbox/runtimes/node/24',
    distributionBaseUrl: 'https://nodejs.org/dist',
    trustedReleaseKeys: NODE_RELEASE_KEYS,
  },
  '26': {
    releaseLine: '26',
    version: '26.13.1',
    runtimeRoot: '/opt/devbox/runtimes/node/26',
    distributionBaseUrl: 'https://nodejs.org/dist',
    trustedReleaseKeys: NODE_RELEASE_KEYS,
  },
}

export const PACKAGED_AGENTS: Readonly<Record<string, PackagedAgent>> = {
  'claude-code': {
    home: { volumeName: 'devbox-claude', target: '/home/devbox/.claude' },
    installation: {
      url: 'https://claude.ai/install.sh',
      shell: 'bash',
      preInstallCommands: ["echo '{}' > /home/devbox/.claude.json"],
    },
    supportsNotifications: true,
    notificationInstallationCommands: [
      'claude plugin marketplace add ycs77/claude-code-notifications',
      'claude plugin install notification-basic-wsl@ycs77-notifications',
    ],
    skillInstallationTarget: 'claude-code',
  },
  codex: {
    home: { volumeName: 'devbox-codex', target: '/home/devbox/.codex' },
    installation: { url: 'https://chatgpt.com/codex/install.sh', shell: 'sh' },
    supportsNotifications: true,
    skillInstallationTarget: 'codex',
    notificationInstallationCommands: [
      'codex plugin marketplace add ycs77/codex-notifications',
      'codex plugin add notification-basic-wsl@ycs77-notifications',
    ],
  },
  agy: {
    home: { volumeName: 'devbox-agy', target: '/home/devbox/.gemini' },
    installation: { url: 'https://antigravity.google/cli/install.sh', shell: 'bash' },
    supportsNotifications: false,
  },
  omp: {
    home: { volumeName: 'devbox-omp', target: '/home/devbox/.omp' },
    installation: { url: 'https://omp.sh/install', shell: 'sh' },
    supportsNotifications: true,
    skillInstallationTarget: 'codex',
    notificationInstallationCommands: [
      'omp plugin marketplace add ycs77/omp-notifications',
      'omp plugin install notification-basic@ycs77-notifications',
    ],
  },
}

export const PACKAGED_RUNTIME_CATALOG = {
  runtimes: {
    node: Object.keys(PACKAGED_NODE_RECIPES).toSorted((a, b) => Number(b) - Number(a)),
  },
  agents: Object.keys(PACKAGED_AGENTS),
}
