import os from "node:os";
import path from "node:path";

/**
 * 应用图标：窗口标题栏 / 任务栏 / 侧边栏用的那张图。
 *
 * 永远使用内置资源（打包进 ASSETS 的 icon.svg / icon.png），二进制安全：
 * 不再扫描用户目录找"自定义图标"。旧流程会把数据目录里的 icon.png 诊断副本
 * 误当用户图标读回（且按 UTF-8 解码），二进制被替换成 U+FFFD 后写进 hicolor，
 * 导致图标自我损坏成齿轮，因此该流程已整体移除。
 */

/** 数据目录：AGENT_UI_DATA > ~/.mini-agent。仅作日志/杂项用途，不再存放图标 */
export function defaultDataDir(): string {
  return process.env.AGENT_UI_DATA || path.join(os.homedir(), ".mini-agent");
}
