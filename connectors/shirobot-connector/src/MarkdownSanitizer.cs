using System.Text.RegularExpressions;

namespace AgentPlatform.ShirobotConnector;

/// <summary>
/// Converts raw Markdown into clean, readable IM plain text when the target
/// adapter does not support native Markdown or falls back to plain text.
/// Preserves URLs, numbers, code blocks, and ASCII diagrams without leaking
/// raw syntax like **bold**, ### headings, [title](url), or |---|---| tables.
/// </summary>
internal static partial class MarkdownSanitizer
{
    public static string ToPlainText(string input)
    {
        if (string.IsNullOrEmpty(input)) return input;

        var preserveLeadingSpace =
            input.Length > 0 && input[0] is ' ' or '\t';
        var normalized = input.Replace("\r\n", "\n");
        var lines = normalized.Split('\n');
        var output = new List<string>(lines.Length);
        var inCodeFence = false;

        foreach (var rawLine in lines)
        {
            var trimmed = rawLine.Trim();
            if (trimmed.StartsWith("```", StringComparison.Ordinal))
            {
                inCodeFence = !inCodeFence;
                continue;
            }

            if (inCodeFence)
            {
                output.Add(rawLine);
                continue;
            }

            // Drop horizontal rules (---, ***, ___)
            if (HorizontalRuleRegex().IsMatch(trimmed))
            {
                continue;
            }

            // Drop Markdown table separator rows (| --- | :---: |)
            if (TableSeparatorRegex().IsMatch(trimmed))
            {
                continue;
            }

            // Convert Markdown table data rows (| a | b |) into readable bullet lines
            if (trimmed.StartsWith('|') && trimmed.EndsWith('|') && trimmed.Length >= 2)
            {
                var cells = trimmed
                    .Trim('|')
                    .Split('|')
                    .Select(c => StripInlineMarkdown(c.Trim()))
                    .Where(c => c.Length > 0)
                    .ToArray();
                if (cells.Length > 0)
                {
                    output.Add("· " + string.Join(" · ", cells));
                }
                continue;
            }

            var line = rawLine;

            // Convert ATX headings (# .. ######) cleanly without heavy 【】 brackets
            var heading = HeadingRegex().Match(line);
            if (heading.Success)
            {
                var title = StripInlineMarkdown(heading.Groups[1].Value.Trim());
                output.Add(title.Length > 0 ? $"▸ {title}" : "");
                continue;
            }

            // Strip blockquote prefix (> )
            line = BlockquoteRegex().Replace(line, "");

            // Normalize Markdown unordered list markers (- / * ) to clean dot
            line = UnorderedListRegex().Replace(line, "$1· ");

            output.Add(StripInlineMarkdown(line));
        }

        var joined = string.Join("\n", output);
        joined = ExcessBlankLinesRegex().Replace(joined, "\n\n").Trim();
        return preserveLeadingSpace && joined.Length > 0 ? " " + joined : joined;
    }

    private static string StripInlineMarkdown(string text)
    {
        if (string.IsNullOrEmpty(text)) return text;

        var s = text;

        // Images ![alt](url) -> alt (url) or url
        s = ImageLinkRegex().Replace(s, m =>
        {
            var alt = m.Groups[1].Value.Trim();
            var url = m.Groups[2].Value.Trim();
            return string.IsNullOrEmpty(alt) ? url : $"{alt} ({url})";
        });

        // Links [label](url) -> label (url) (or just url if label == url)
        s = MarkdownLinkRegex().Replace(s, m =>
        {
            var label = m.Groups[1].Value.Trim();
            var url = m.Groups[2].Value.Trim();
            if (string.IsNullOrEmpty(label) || string.Equals(label, url, StringComparison.OrdinalIgnoreCase))
            {
                return url;
            }
            return $"{label} ({url})";
        });

        // Inline code `code` -> code
        s = InlineCodeRegex().Replace(s, "$1");

        // Bold **text** and __text__
        s = BoldStarRegex().Replace(s, "$1");
        s = BoldUnderscoreRegex().Replace(s, "$1");

        // Strikethrough ~~text~~
        s = StrikeRegex().Replace(s, "$1");

        // Italic *text* (avoid touching math like 137 * 29 by requiring non-whitespace edges)
        s = ItalicStarRegex().Replace(s, "$1");

        return s;
    }

    [GeneratedRegex(@"^\s*(?:[-*_]\s*){3,}$")]
    private static partial Regex HorizontalRuleRegex();

    [GeneratedRegex(@"^\|(?:\s*:?-{2,}:?\s*\|)+\s*$")]
    private static partial Regex TableSeparatorRegex();

    [GeneratedRegex(@"^\s*#{1,6}\s+(.+?)\s*#*\s*$")]
    private static partial Regex HeadingRegex();

    [GeneratedRegex(@"^\s*>\s?")]
    private static partial Regex BlockquoteRegex();

    [GeneratedRegex(@"^(\s*)[-*+]\s+")]
    private static partial Regex UnorderedListRegex();

    [GeneratedRegex(@"!\[([^\]]*)\]\((https?://[^\s)]+)\)")]
    private static partial Regex ImageLinkRegex();

    [GeneratedRegex(@"\[([^\]]+)\]\((https?://[^\s)]+)\)")]
    private static partial Regex MarkdownLinkRegex();

    [GeneratedRegex(@"`([^`\n´ω･≧≦∀ﾟД]+)`")]
    private static partial Regex InlineCodeRegex();

    [GeneratedRegex(@"\*\*([^\n*](?:[^\n]*?[^\n*])?)\*\*")]
    private static partial Regex BoldStarRegex();

    [GeneratedRegex(@"(?<!\w)__([^\n_](?:[^\n]*?[^\n_])?)__(?!\w)")]
    private static partial Regex BoldUnderscoreRegex();

    [GeneratedRegex(@"~~([^\n~](?:[^\n]*?[^\n~])?)~~")]
    private static partial Regex StrikeRegex();

    [GeneratedRegex(@"(?<![\w*(])\*([^\s*\n()´ω･≧≦](?:[^\n*()´ω･≧≦]*?[^\s*\n()´ω･≧≦])?)\*(?![\w*)])")]
    private static partial Regex ItalicStarRegex();

    [GeneratedRegex(@"\n{3,}")]
    private static partial Regex ExcessBlankLinesRegex();
}
