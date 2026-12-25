' AgentRouter 桥：后台无窗口启动（相对于本文件定位 server.js，不依赖固定路径）
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
Set sh = CreateObject("WScript.Shell")
sh.Run "node """ & dir & "\agentrouter-bridge\server.js""", 0, False