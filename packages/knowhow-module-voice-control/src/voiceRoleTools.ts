// Exact capabilities: new computer-use tools don't automatically cross role boundaries.
const inspect = [
  'GetScreenSize', 'GetDisplays', 'GetActiveBrowserTab', 'ListWindows', 'GetActiveWindow',
  'Screenshot', 'ScreenshotRegion', 'GetPixelColor', 'GetPixelColors', 'GetMousePosition',
  'AccessibilityElements', 'ReadText', 'FindColorRegions', 'FindBoxes', 'FindRegions', 'FindShape',
  'RegionContains', 'ListRegions', 'OverlayGet', 'ListRunningAutomations', 'KeyState',
];
const computer = (names: string[]) => names.map(n => `computerUse${n}`);
const common = [
  'finalAnswer', 'expandTokens', 'sendAgentMessage', 'replyToParent', 'waitForAgentCompleted',
  'waitForAgentMessage', 'observeAgent', 'listAgents', ...computer(inspect),
];

export const engineerTools = [
  ...common, 'readFile', 'textSearch', 'fileSearch',
  ...computer(['ListAutomationExtensions', 'ListAutomations', 'TestAutomation', 'WriteAutomation']),
];

export const operatorTools = [
  ...common, 'waitForInput', 'voiceFast', 'voiceCommands', 'voiceEngineer', 'voiceStatus', 'voiceCancel', 'voiceReplyLayout',
  ...computer([
    'FocusWindow', 'FocusWindowById', 'ScreenshotWindow', 'ScreenshotWindowTiles', 'NavigateActiveBrowser',
    'SelectAccessibilityOption', 'ActivateAccessibilityElement', 'SetAccessibilityValue', 'PerformAccessibilityAction',
    'MoveMouse', 'Click', 'DoubleClick', 'ClickAt', 'DragMouse', 'Scroll', 'SmoothScroll', 'TypeText',
    'PressKey', 'Hotkey', 'RunComputerMacro', 'ReadClipboard', 'WriteClipboard', 'DefineRegion', 'DefineRegionShape', 'ClearRegion',
    'OverlaySave', 'OverlayLoad', 'OverlayUnload', 'OverlayListSaved', 'OverlayDeleteSaved', 'OverlayMount',
    'OverlayEval', 'OverlayClear', 'OverlayDraw', 'RunAutomation', 'StopAutomation', 'PauseAutomation', 'ResumeAutomation',
  ]),
];
