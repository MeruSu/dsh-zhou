# 往这个仓库写东西之前

三条真实踩过的坑，每条都附了判据或操作，不是原则。

## 1. 写 Markdown 一律用 PowerShell 单引号 here-string

用双引号 here-string（`@"…"@`）往文件里写正文时，PowerShell 会把 `\a` `\b` `\r` `\t` 当转义序列先解掉，写进去的是控制字符而不是那两个字符。`ddba8dc` 那次就是这样：CHANGELOG 与一处测试注释里 26 个字符被吃掉，`agent-roster` 变成 `gent-roster`、`busy` 变成 `usy`，而文件看起来「有内容」。

所以：

```powershell
# 对
$body = @'
正文里的 \n \t \a 原样保留
'@
Set-Content -Path x.md -Value $body -NoNewline

# 错：\a \b \r \t 会被解成控制字符
$body = @"
正文里的 \n \t \a 不是原样
"@
```

写完用**边界判据**扫一遍，别用子串匹配——`gent-roster` 是 `agent-roster` 的子串，两边都数是同一个数，看不出错：

```powershell
Select-String -Path *.md -Pattern '[\x00-\x08\x0B\x0C\x0E-\x1F]'
Select-String -Path *.md -Pattern '(?<![A-Za-z])(gent-roster|osterTouch|eturn module|usy(?![a-z]))'
```

（本文件第 1 节里那两处示例句会被这两条判据命中，是正当的——判断标准是「命中处是不是在讲这个坑」。）

## 2. 不要手写 tag

tag 的内容以 registry 为准：先读某个版本的 `gitHead`，确认它指向哪个提交，再决定 tag 打在哪。凭记忆或凭「应该是这版」手打，会打出一个不存在的版本号——`v3.20.8` 就是这么来的（npm 上没有这个版本），事后得删掉重打。已推出去的 tag 不要 `git tag -f` 覆盖，删掉重打再单独推。

## 3. 发版由 leader 收口

开发席交付 `dist/<name>-<version>.tgz` 与字节数、条目数、sha256；`npm publish`、推 `main`、推 tag 都由 leader 做。报「发了什么」时以 registry 的 `dist.shasum` 与 `gitHead` 为准，本地 tgz 只是留档。
