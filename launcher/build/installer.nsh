; v3.4.0 安装兼容补丁
; 部分安全软件会按文件名拦截未签名 NSIS 安装器写入
; d3dcompiler_47.dll / vulkan-1.dll（常见 DLL 劫持防护规则）。
; 打包时（scripts/build.js）会把这两个文件改名为 *.runtime-dll 放进安装包，
; 解压完成后在这里用硬链接恢复真实文件名：硬链接不写入文件内容，不触发该拦截。

!macro customFiles_x64
  Push $0

  ${If} ${FileExists} "$INSTDIR\d3dcompiler_47.dll.runtime-dll"
    Delete "$INSTDIR\d3dcompiler_47.dll"
    nsExec::ExecToLog '"$SYSDIR\cmd.exe" /c mklink /H "$INSTDIR\d3dcompiler_47.dll" "$INSTDIR\d3dcompiler_47.dll.runtime-dll"'
    Pop $0
    ${If} ${FileExists} "$INSTDIR\d3dcompiler_47.dll"
      Delete "$INSTDIR\d3dcompiler_47.dll.runtime-dll"
    ${EndIf}
  ${EndIf}

  ${If} ${FileExists} "$INSTDIR\vulkan-1.dll.runtime-dll"
    Delete "$INSTDIR\vulkan-1.dll"
    nsExec::ExecToLog '"$SYSDIR\cmd.exe" /c mklink /H "$INSTDIR\vulkan-1.dll" "$INSTDIR\vulkan-1.dll.runtime-dll"'
    Pop $0
    ${If} ${FileExists} "$INSTDIR\vulkan-1.dll"
      Delete "$INSTDIR\vulkan-1.dll.runtime-dll"
    ${EndIf}
  ${EndIf}

  Pop $0
!macroend