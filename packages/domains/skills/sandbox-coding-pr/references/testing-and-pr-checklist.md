# 测试与 PR 交付检查清单

## 1. Conventional Commits 标题格式
- `feat(<scope>): <description>`：新功能
- `fix(<scope>): <description>`：缺陷修复
- `refactor(<scope>): <description>`：重构（无行为变化）
- `test(<scope>): <description>`：补充或修正测试
- `docs(<scope>): <description>`：文档更新

## 2. 提交前本地检查
```bash
git status -sb
git diff --stat
# 按仓库技术栈执行对应检查，例如：
# Node/TS: npm run build && npm run typecheck && npm test
# .NET: dotnet build && dotnet test
# Python: pytest
```

## 3. PR Body 必备三段式
1. **改动摘要**：2–4 条说明改了什么、为什么这样改。
2. **影响边界**：是否涉及 API 契约、数据库迁移或配置兼容性。
3. **实测结果**：贴出实际运行通过的命令与测试通过数（严禁编造）。
