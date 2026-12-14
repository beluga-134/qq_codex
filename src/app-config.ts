//! exe 同目录 config.json 的前端一侧：启动时拉一次；Rust 盯着文件改动（含 cornerView 脚本），变了广播 config-changed，再拉一次。
//! 拿到配置后分发：tokenPanel → token-usage.ts 的面板底色；cornerView → stage.ts 加载外置场景脚本；openWith 只在 Rust 用。
import { listen } from "@tauri-apps/api/event";
import { backend, type AppConfig } from "./backend";
import { applyCornerViewConfig, loadCornerViewScript } from "./stage";
import { setTokenPanelStyle } from "./token-usage";
import { showToast } from "./ui";

export const CONFIG_CHANGED_EVENT = "config-changed";

let current: AppConfig | null = null;
let lastError: string | null = null;

export function currentAppConfig(): AppConfig | null {
  return current;
}

export async function initAppConfig(): Promise<void> {
  if ("__TAURI_INTERNALS__" in window) {
    void listen(CONFIG_CHANGED_EVENT, () => {
      void refreshAppConfig();
    });
  }
  await refreshAppConfig();
}

export async function refreshAppConfig(): Promise<void> {
  try {
    const response = await backend.getConfig();
    const previous = current?.cornerView;
    applyAppConfig(response.config);
    // 文件写坏时 Rust 保留上一份能用的配置，这里提示一次，同一条错误不重复弹
    if (response.error && response.error !== lastError) {
      showToast(`config.json 有问题，先按上一份能用的显示：${response.error}`);
    }
    lastError = response.error;
    // cornerView 节本身没变（只是脚本文件改了）：让 stage 重读脚本；变了则 applyCornerViewConfig 已处理
    if (previous && JSON.stringify(previous) === JSON.stringify(response.config.cornerView)) {
      void loadCornerViewScript("file");
    }
  } catch (error) {
    console.warn("读取 config.json 夋试败", error);
  }
}

export function applyAppConfig(config: AppConfig): void {
  current = config;
  setTokenPanelStyle(config.tokenPanel);
  void applyCornerViewConfig(config.cornerView);
}
