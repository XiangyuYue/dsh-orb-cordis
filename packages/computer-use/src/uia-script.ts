/**
 * Windows UI Automation helper script (PowerShell 5.1 + in-memory C#).
 *
 * Why a child process: the orb host must not load another native module into the Electron
 * process (2026-11-15 heap crash). `powershell.exe` ships with Windows, carries the .NET
 * UIAutomationClient assemblies, and keeps every COM call out of the host.
 *
 * Protocol: one base64(UTF-8 JSON) request per stdin line, one UTF-8 JSON response per stdout
 * line. Methods: `ping`, `windows`, `tree`, `act`.
 */

/** The script text, embedded so packaging needs no extra assets. */
export const UIA_HELPER_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
try {
  [Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
  [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
} catch { }
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$source = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;

namespace DshOrbUia
{
  public class Entry
  {
    public AutomationElement El;
    public long Hwnd;
    public int Pid;
    public string Type;
    public string Name;
    public System.Windows.Rect Rect;
  }

  public class WinInfo
  {
    public long Hwnd;
    public int Pid;
    public string Name;
    public string Cls;
    public string Type;
    public string Proc;
    public bool Active;
    public double W;
    public double H;
  }

  public class WalkState
  {
    public int DepthLimit;
    public int Limit;
    public string Filter;
    public bool Raw;
    public int MaxChars;
    public StringBuilder Sb;
    public int Printed;
    public int Visited;
    public bool Truncated;
    public bool Stopped;
    public long Hwnd;
    public Stopwatch Sw;
  }

  public class TreeResult
  {
    public string Text;
    public int Printed;
    public int Visited;
    public bool Truncated;
  }

  public static class Engine
  {
    [DllImport("user32.dll")]
    static extern IntPtr GetForegroundWindow();

    static Dictionary<string, Entry> refs = new Dictionary<string, Entry>();
    static Dictionary<int, string> procNames = new Dictionary<int, string>();
    static int seq = 0;

    public static string Ping(int id)
    {
      return "{\"id\":" + id + ",\"ok\":true,\"pong\":true}";
    }

    static string Js(string s)
    {
      if (s == null) return "null";
      StringBuilder b = new StringBuilder(s.Length + 16);
      b.Append('"');
      foreach (char c in s)
      {
        switch (c)
        {
          case '"': b.Append("\\\""); break;
          case '\\': b.Append("\\\\"); break;
          case '\n': b.Append("\\n"); break;
          case '\r': b.Append("\\r"); break;
          case '\t': b.Append("\\t"); break;
          default:
            if (c < 32) b.Append("\\u").Append(((int)c).ToString("x4"));
            else b.Append(c);
            break;
        }
      }
      b.Append('"');
      return b.ToString();
    }

    static string Err(int id, string code, string msg)
    {
      return "{\"id\":" + id + ",\"ok\":false,\"code\":" + Js(code) + ",\"error\":" + Js(msg) + "}";
    }

    static string Clean(string s, int max)
    {
      if (s == null) return "";
      StringBuilder b = new StringBuilder();
      bool prevSpace = false;
      for (int i = 0; i < s.Length; i++)
      {
        char c = s[i];
        if (char.IsWhiteSpace(c) || char.IsControl(c))
        {
          if (!prevSpace) { b.Append(' '); prevSpace = true; }
        }
        else
        {
          b.Append(c);
          prevSpace = false;
        }
      }
      string r = b.ToString().Trim();
      if (r.Length > max) r = r.Substring(0, max - 1) + "…";
      return r;
    }

    static string Num(double d)
    {
      return Math.Round(d, 2).ToString(CultureInfo.InvariantCulture);
    }

    static string TypeName(ControlType ct)
    {
      string p = ct == null ? "" : ct.ProgrammaticName;
      int i = p.IndexOf('.');
      return i >= 0 ? p.Substring(i + 1) : p;
    }

    static string ProcName(int pid)
    {
      if (procNames.ContainsKey(pid)) return procNames[pid];
      string n = "";
      try { n = Process.GetProcessById(pid).ProcessName; }
      catch { n = ""; }
      procNames[pid] = n;
      return n;
    }

    static List<WinInfo> GetWindows()
    {
      List<WinInfo> list = new List<WinInfo>();
      long fg = 0;
      try { fg = GetForegroundWindow().ToInt64(); }
      catch { }
      AutomationElementCollection col = null;
      try { col = AutomationElement.RootElement.FindAll(TreeScope.Children, Condition.TrueCondition); }
      catch { return list; }
      foreach (AutomationElement w in col)
      {
        try
        {
          long hwnd = w.Current.NativeWindowHandle;
          if (hwnd == 0) continue;
          if (w.Current.IsOffscreen) continue;
          System.Windows.Rect r = w.Current.BoundingRectangle;
          if (r.Width < 20 || r.Height < 20) continue;
          string cls = w.Current.ClassName ?? "";
          if (cls == "Progman" || cls == "WorkerW" || cls == "Shell_TrayWnd" || cls == "Shell_SecondaryTrayWnd") continue;
          string type = TypeName(w.Current.ControlType);
          if (type == "ToolTip") continue;
          WinInfo wi = new WinInfo();
          wi.Hwnd = hwnd;
          wi.Pid = w.Current.ProcessId;
          wi.Name = Clean(w.Current.Name, 120);
          wi.Cls = cls;
          wi.Type = type;
          wi.Proc = ProcName(wi.Pid);
          wi.Active = hwnd == fg;
          wi.W = r.Width;
          wi.H = r.Height;
          list.Add(wi);
        }
        catch { }
      }
      return list;
    }

    public static string Windows(int id)
    {
      List<WinInfo> list = GetWindows();
      StringBuilder t = new StringBuilder();
      StringBuilder arr = new StringBuilder();
      t.Append("共 " + list.Count + " 个可见窗口（靠前的在上面；★ 是当前前台窗口）：\n");
      for (int i = 0; i < list.Count; i++)
      {
        WinInfo w = list[i];
        t.Append("hwnd=0x").Append(w.Hwnd.ToString("X")).Append("  ").Append(w.Name.Length > 0 ? w.Name : "(无标题)").Append("  [").Append(w.Proc).Append(", ").Append((int)Math.Round(w.W)).Append("×").Append((int)Math.Round(w.H)).Append("]");
        if (w.Active) t.Append(" ★");
        t.Append("\n");
        if (i > 0) arr.Append(",");
        arr.Append("{\"hwnd\":").Append(w.Hwnd).Append(",\"title\":").Append(Js(w.Name)).Append(",\"process\":").Append(Js(w.Proc)).Append(",\"active\":").Append(w.Active ? "true" : "false").Append(",\"type\":").Append(Js(w.Type)).Append("}");
      }
      return "{\"id\":" + id + ",\"ok\":true,\"text\":" + Js(t.ToString()) + ",\"windows\":[" + arr + "]}";
    }

    public static string SecureRegions(int id, long hwnd)
    {
      try
      {
        AutomationElement root = hwnd == 0
          ? AutomationElement.RootElement
          : AutomationElement.FromHandle(new IntPtr(hwnd));
        CacheRequest cache = new CacheRequest();
        cache.Add(AutomationElement.IsOffscreenProperty);
        cache.Add(AutomationElement.BoundingRectangleProperty);
        cache.AutomationElementMode = AutomationElementMode.Full;
        using (cache.Activate())
        {
          AutomationElementCollection fields = root.FindAll(
            TreeScope.Descendants,
            new PropertyCondition(AutomationElement.IsPasswordProperty, true));
          StringBuilder arr = new StringBuilder();
          for (int i = 0; i < fields.Count; i++)
          {
            AutomationElement field = fields[i];
            try
            {
              bool offscreen;
              System.Windows.Rect rect;
              try
              {
                offscreen = field.Cached.IsOffscreen;
                rect = field.Cached.BoundingRectangle;
              }
              catch
              {
                offscreen = field.Current.IsOffscreen;
                rect = field.Current.BoundingRectangle;
              }
              if (offscreen) continue;
              if (Double.IsNaN(rect.X) || Double.IsNaN(rect.Y) || Double.IsInfinity(rect.X) || Double.IsInfinity(rect.Y)) continue;
              if (rect.Width <= 0 || rect.Height <= 0 || Double.IsNaN(rect.Width) || Double.IsNaN(rect.Height)) continue;
              if (arr.Length > 0) arr.Append(",");
              arr.Append("{\"x\":").Append(Num(rect.X))
                .Append(",\"y\":").Append(Num(rect.Y))
                .Append(",\"width\":").Append(Num(rect.Width))
                .Append(",\"height\":").Append(Num(rect.Height)).Append("}");
            }
            catch { }
          }
          return "{\"id\":" + id + ",\"ok\":true,\"regions\":[" + arr + "]}";
        }
      }
      catch (Exception error)
      {
        return Err(id, "secure_regions_failed", error.Message);
      }
    }

    static string PatternList(AutomationElement el)
    {
      try
      {
        AutomationPattern[] pats = el.GetSupportedPatterns();
        StringBuilder b = new StringBuilder();
        foreach (AutomationPattern p in pats)
        {
          string n = p == null ? "" : p.ProgrammaticName;
          int dot = n.IndexOf('.');
          if (dot > 0) n = n.Substring(0, dot);
          if (b.Length > 0) b.Append(", ");
          b.Append(n);
        }
        return b.ToString();
      }
      catch { return ""; }
    }

    public class NodeInfo
    {
      public string Line;
      public string Sig;
      public string Type;
      public string Name;
      public int Pid;
      public System.Windows.Rect Rect;
    }

    static NodeInfo Describe(AutomationElement el, WalkState st)
    {
      string type = TypeName(el.Current.ControlType);
      string name = Clean(el.Current.Name, 80);
      bool enabled = true;
      bool off = false;
      try { enabled = el.Current.IsEnabled; } catch { }
      try { off = el.Current.IsOffscreen; } catch { }

      AutomationPattern[] pats = null;
      try { pats = el.GetSupportedPatterns(); } catch { pats = new AutomationPattern[0]; }
      bool hasInvoke = false, hasValue = false, hasToggle = false, hasSelect = false, hasExpand = false;
      bool hasRange = false, hasSelection = false;
      foreach (AutomationPattern p in pats)
      {
        if (p == null) continue;
        string pn = p.ProgrammaticName;
        if (pn == InvokePattern.Pattern.ProgrammaticName) hasInvoke = true;
        else if (pn == ValuePattern.Pattern.ProgrammaticName) hasValue = true;
        else if (pn == TogglePattern.Pattern.ProgrammaticName) hasToggle = true;
        else if (pn == SelectionItemPattern.Pattern.ProgrammaticName) hasSelect = true;
        else if (pn == ExpandCollapsePattern.Pattern.ProgrammaticName) hasExpand = true;
        else if (pn == RangeValuePattern.Pattern.ProgrammaticName) hasRange = true;
        else if (pn == SelectionPattern.Pattern.ProgrammaticName) hasSelection = true;
      }

      List<string> tags = new List<string>();
      string valText = null;
      if (hasInvoke) tags.Add("invoke");
      if (hasToggle)
      {
        try
        {
          TogglePattern tp = (TogglePattern)el.GetCurrentPattern(TogglePattern.Pattern);
          tags.Add("toggle:" + tp.Current.ToggleState.ToString().ToLowerInvariant());
        }
        catch { tags.Add("toggle"); }
      }
      if (hasSelect)
      {
        try
        {
          SelectionItemPattern sip = (SelectionItemPattern)el.GetCurrentPattern(SelectionItemPattern.Pattern);
          tags.Add(sip.Current.IsSelected ? "select:selected" : "select");
        }
        catch { tags.Add("select"); }
      }
      if (hasExpand)
      {
        try
        {
          ExpandCollapsePattern ecp = (ExpandCollapsePattern)el.GetCurrentPattern(ExpandCollapsePattern.Pattern);
          tags.Add("expand:" + ecp.Current.ExpandCollapseState.ToString().ToLowerInvariant());
        }
        catch { tags.Add("expand"); }
      }
      if (hasRange)
      {
        try
        {
          RangeValuePattern rvp = (RangeValuePattern)el.GetCurrentPattern(RangeValuePattern.Pattern);
          tags.Add("range:" + Num(rvp.Current.Value) + " (" + Num(rvp.Current.Minimum) + ".." + Num(rvp.Current.Maximum) + ")");
        }
        catch { tags.Add("range"); }
      }
      if (hasValue)
      {
        try
        {
          ValuePattern vp = (ValuePattern)el.GetCurrentPattern(ValuePattern.Pattern);
          valText = Clean(vp.Current.Value, 120);
          if (vp.Current.IsReadOnly) tags.Add("readonly");
        }
        catch { }
      }
      if (hasSelection) tags.Add("selection");

      bool container = (type == "Pane" || type == "Group" || type == "Window" || type == "TitleBar" || type == "ToolBar" || type == "MenuBar" || type == "ScrollBar" || type == "Thumb" || type == "Separator" || type == "StatusBar" || type == "Header" || type == "HeaderItem");
      bool always = (type == "Edit" || type == "ComboBox" || type == "Slider" || type == "Spinner" || type == "Document" || type == "List" || type == "Tree" || type == "Menu" || type == "Tab" || type == "Table" || type == "DataGrid" || type == "DataItem");
      bool interactive = hasInvoke || hasValue || hasToggle || hasSelect || hasExpand || hasRange || hasSelection;
      bool print;
      if (st.Raw) print = true;
      else
      {
        print = interactive || (name.Length > 0 && !container) || always;
        if (type == "ToolTip" || type == "ScrollBar" || type == "Thumb" || type == "Separator" || type == "Image" && name.Length == 0) print = false;
        if (type == "Text" && name.Length == 0) print = false;
        if (type == "Pane" && name.Length == 0 && !interactive) print = false;
      }
      if (print && st.Filter.Length > 0)
      {
        string hay = (type + " " + name).ToLowerInvariant();
        if (hay.IndexOf(st.Filter) < 0) print = false;
      }
      if (!print) return null;

      StringBuilder line = new StringBuilder();
      line.Append(type);
      if (name.Length > 0) line.Append(" \"").Append(name).Append("\"");
      if (st.Raw)
      {
        try
        {
          System.Windows.Rect r = el.Current.BoundingRectangle;
          line.Append(" @(").Append((int)r.X).Append(",").Append((int)r.Y).Append(" ").Append((int)r.Width).Append("×").Append((int)r.Height).Append(")");
        }
        catch { }
        string pl = PatternList(el);
        if (pl.Length > 0) line.Append(" {").Append(pl).Append("}");
      }
      if (valText != null) line.Append(" value=\"").Append(valText).Append("\"");
      if (tags.Count > 0) line.Append(" [").Append(string.Join(", ", tags.ToArray())).Append("]");
      if (!enabled) line.Append(" (disabled)");
      if (off) line.Append(" (offscreen)");

      NodeInfo info = new NodeInfo();
      info.Line = line.ToString();
      info.Type = type;
      info.Name = name;
      try { info.Pid = el.Current.ProcessId; } catch { }
      try { info.Rect = el.Current.BoundingRectangle; } catch { }
      // Sibling-run signature: digits collapsed so "加载并跳转到第 73 轮" and "...第 74 轮" match.
      StringBuilder sig = new StringBuilder(type);
      sig.Append('|');
      for (int i = 0; i < name.Length; i++)
      {
        char ch = name[i];
        sig.Append(char.IsDigit(ch) ? '#' : ch);
      }
      info.Sig = sig.ToString();
      return info;
    }

    static void WalkChildren(AutomationElement parent, int level, int printDepth, TreeWalker walker, WalkState st)
    {
      AutomationElement child = null;
      try { child = walker.GetFirstChild(parent); }
      catch { return; }
      string lastSig = null;
      int run = 0;
      int omitted = 0;
      string omittedExample = "";
      const int MAX_RUN = 6;
      while (child != null && !st.Stopped)
      {
        // Never read Name/ValuePattern or descendants of a password field.
        bool secure = false;
        try { secure = child.Current.IsPassword; } catch { }
        if (secure)
        {
          try { child = walker.GetNextSibling(child); }
          catch { break; }
          continue;
        }
        if (st.Sw.ElapsedMilliseconds > 6000 || st.Visited > 8000)
        {
          st.Truncated = true;
          break;
        }
        st.Visited++;
        bool printedThis = false;
        NodeInfo nd = null;
        try { nd = Describe(child, st); }
        catch { }
        if (nd != null)
        {
          bool suppress = false;
          if (!st.Raw)
          {
            if (nd.Sig == lastSig) run++;
            else
            {
              if (omitted > 0)
              {
                st.Sb.Append(new string(' ', printDepth * 2)).Append("…（另有 ").Append(omitted).Append(" 个同类控件未列出：").Append(omittedExample).Append("；可用 filter 按名称查找）\n");
                omitted = 0;
              }
              lastSig = nd.Sig;
              run = 1;
            }
            if (run > MAX_RUN)
            {
              omitted++;
              omittedExample = nd.Type + (nd.Name.Length > 0 ? " \"" + nd.Name + "\"" : "");
              suppress = true;
            }
          }
          if (!suppress)
          {
            if (st.Printed >= st.Limit || st.Sb.Length > st.MaxChars)
            {
              st.Truncated = true;
              st.Stopped = true;
              break;
            }
            string r = "e" + (++seq);
            Entry e = new Entry();
            e.El = child;
            e.Hwnd = st.Hwnd;
            e.Type = nd.Type;
            e.Name = nd.Name;
            e.Pid = nd.Pid;
            e.Rect = nd.Rect;
            refs[r] = e;
            st.Sb.Append(new string(' ', printDepth * 2)).Append(r).Append(' ').Append(nd.Line).Append('\n');
            st.Printed++;
            printedThis = true;
          }
          else
          {
            // Repeated sibling: skip its subtree too (these runs are leaf lists).
            try { child = walker.GetNextSibling(child); }
            catch { break; }
            continue;
          }
        }
        if (nd == null && omitted > 0 && lastSig != null)
        {
          // A non-printed node does not break a run (containers often interleave).
        }
        if (level + 1 < st.DepthLimit)
        {
          WalkChildren(child, level + 1, printedThis ? printDepth + 1 : printDepth, walker, st);
        }
        if (st.Stopped) break;
        try { child = walker.GetNextSibling(child); }
        catch { break; }
      }
      if (omitted > 0 && !st.Stopped)
      {
        st.Sb.Append(new string(' ', printDepth * 2)).Append("…（另有 ").Append(omitted).Append(" 个同类控件未列出：").Append(omittedExample).Append("；可用 filter 按名称查找）\n");
      }
    }

    static TreeResult BuildTree(long hwnd, int depthLimit, int limit, string filter, bool raw, int maxChars)
    {
      TreeResult res = new TreeResult();
      refs.Clear();
      seq = 0;
      AutomationElement root = null;
      try { root = AutomationElement.FromHandle(new IntPtr(hwnd)); }
      catch { res.Text = ""; res.Truncated = false; return res; }
      if (root == null) { res.Text = ""; return res; }
      TreeWalker walker = raw ? TreeWalker.RawViewWalker : TreeWalker.ControlViewWalker;
      WalkState st = new WalkState();
      st.DepthLimit = depthLimit;
      st.Limit = limit;
      st.Filter = (filter ?? "").ToLowerInvariant();
      st.Raw = raw;
      st.MaxChars = maxChars;
      st.Sb = new StringBuilder();
      st.Hwnd = hwnd;
      st.Sw = Stopwatch.StartNew();
      string title = "";
      string cls = "";
      try { title = Clean(root.Current.Name, 120); } catch { }
      try { cls = root.Current.ClassName ?? ""; } catch { }
      st.Sb.Append("窗口 hwnd=0x").Append(hwnd.ToString("X")).Append("：").Append(title.Length > 0 ? title : "(无标题)").Append("  [class=").Append(cls).Append("]\n");
      try
      {
        WalkChildren(root, 0, 0, walker, st);
      }
      catch { st.Truncated = true; }
      if (st.Truncated) st.Sb.Append("…（树太大或层级太深，已截断；可传 filter 按名称筛，或减小 depth/limit）\n");
      res.Text = st.Sb.ToString();
      res.Printed = st.Printed;
      res.Visited = st.Visited;
      res.Truncated = st.Truncated;
      return res;
    }

    public static string Tree(int id, long hwnd, int depth, int limit, string filter, bool raw, int maxChars)
    {
      TreeResult tr = BuildTree(hwnd, depth, limit, filter, raw, maxChars);
      if (tr.Text == null || tr.Text.Length == 0)
      {
        return Err(id, "window_unavailable", "窗口不可用或已关闭（hwnd=0x" + hwnd.ToString("X") + "）。先不带参数调用 ui_tree 看当前窗口列表。");
      }
      return "{\"id\":" + id + ",\"ok\":true,\"hwnd\":" + hwnd + ",\"printed\":" + tr.Printed + ",\"visited\":" + tr.Visited + ",\"truncated\":" + (tr.Truncated ? "true" : "false") + ",\"text\":" + Js(tr.Text) + "}";
    }

    static string PatternNames(AutomationElement el)
    {
      string pl = PatternList(el);
      return pl.Length == 0 ? "(none)" : pl;
    }

    public static string Act(int id, string refName, string action, string value, bool hasValue, double number, bool hasNumber, bool refresh, int settle)
    {
      refName = (refName ?? "").Trim().ToLowerInvariant();
      if (!refs.ContainsKey(refName))
      {
        return Err(id, "stale_ref", "控件编号 " + refName + " 不存在或已失效（每次 ui_tree 都会重新编号）。先重新调用 ui_tree 再操作。");
      }
      Entry ent = refs[refName];
      AutomationElement el = ent.El;
      string actionLow = (action ?? "").Trim().ToLowerInvariant();

      try
      {
        if (el.Current.IsPassword) return Err(id, "secure_field", "密码字段不可读、不可写，也不可点击。");
      }
      catch { }

      // The element object may be alive while the UI has moved or changed owner. Reject
      // a stale ref before any focus, invoke, or value write rather than acting elsewhere.
      string elName = "";
      string elType = "";
      bool stale = false;
      try
      {
        elName = Clean(el.Current.Name, 80);
        elType = TypeName(el.Current.ControlType);
        System.Windows.Rect now = el.Current.BoundingRectangle;
        stale = el.Current.ProcessId != ent.Pid
          || elType != ent.Type
          || elName != ent.Name
          || Math.Abs(now.X - ent.Rect.X) > 1
          || Math.Abs(now.Y - ent.Rect.Y) > 1
          || Math.Abs(now.Width - ent.Rect.Width) > 1
          || Math.Abs(now.Height - ent.Rect.Height) > 1;
      }
      catch (ElementNotAvailableException)
      {
        return Err(id, "stale_ref", "控件已不可用（界面变了或该元素已消失）。重新调用 ui_tree。");
      }
      if (stale) return Err(id, "stale_ref", "控件的进程、类型、名称或位置已变化。先重新调用 ui_tree 获取新编号，再执行动作。");

      string done = "";
      try
      {
        if (actionLow == "invoke")
        {
          InvokePattern ip = (InvokePattern)el.GetCurrentPattern(InvokePattern.Pattern);
          ip.Invoke();
          done = "invoked";
        }
        else if (actionLow == "click")
        {
          done = DoClick(el);
        }
        else if (actionLow == "set_value")
        {
          ValuePattern vp = (ValuePattern)el.GetCurrentPattern(ValuePattern.Pattern);
          if (!hasValue) return Err(id, "missing_value", "set_value 需要 value 参数。");
          vp.SetValue(value ?? "");
          done = "value_set";
        }
        else if (actionLow == "focus")
        {
          el.SetFocus();
          done = "focused";
        }
        else if (actionLow == "select")
        {
          SelectionItemPattern sip = (SelectionItemPattern)el.GetCurrentPattern(SelectionItemPattern.Pattern);
          sip.Select();
          done = "selected";
        }
        else if (actionLow == "toggle")
        {
          TogglePattern tp = (TogglePattern)el.GetCurrentPattern(TogglePattern.Pattern);
          tp.Toggle();
          done = "toggled";
        }
        else if (actionLow == "expand")
        {
          ExpandCollapsePattern ecp = (ExpandCollapsePattern)el.GetCurrentPattern(ExpandCollapsePattern.Pattern);
          ecp.Expand();
          done = "expanded";
        }
        else if (actionLow == "collapse")
        {
          ExpandCollapsePattern ecp = (ExpandCollapsePattern)el.GetCurrentPattern(ExpandCollapsePattern.Pattern);
          ecp.Collapse();
          done = "collapsed";
        }
        else if (actionLow == "scroll_into_view")
        {
          ScrollItemPattern s = (ScrollItemPattern)el.GetCurrentPattern(ScrollItemPattern.Pattern);
          s.ScrollIntoView();
          done = "scrolled_into_view";
        }
        else if (actionLow == "range")
        {
          RangeValuePattern rvp = (RangeValuePattern)el.GetCurrentPattern(RangeValuePattern.Pattern);
          if (!hasNumber) return Err(id, "missing_number", "range 需要 number 参数。");
          rvp.SetValue(number);
          done = "range_set";
        }
        else
        {
          return Err(id, "unknown_action", "未知 action：" + actionLow + "。可用：click / invoke / set_value / focus / select / toggle / expand / collapse / scroll_into_view / range。");
        }
      }
      catch (ElementNotAvailableException)
      {
        return Err(id, "stale_ref", "控件已不可用（界面变了或该元素已消失）。重新调用 ui_tree。");
      }
      catch (InvalidOperationException ex)
      {
        return Err(id, "no_pattern", "这个控件不支持 " + actionLow + "（它支持：" + PatternNames(el) + "）。" + ex.Message);
      }
      catch (Exception ex)
      {
        return Err(id, "action_failed", actionLow + " 失败：" + ex.Message + "（控件支持：" + PatternNames(el) + "）");
      }

      if (settle > 0) Thread.Sleep(settle < 0 ? 0 : (settle > 5000 ? 5000 : settle));

      string baseFields = "\"done\":" + Js(done) + ",\"ref\":" + Js(refName) + ",\"element\":" + Js((elType + (elName.Length > 0 ? " \"" + elName + "\"" : "")).Trim()) + ",\"window\":" + ent.Hwnd;
      if (!refresh)
      {
        return "{\"id\":" + id + ",\"ok\":true," + baseFields + ",\"refreshed\":false}";
      }

      List<WinInfo> after = GetWindows();
      long target = ent.Hwnd;
      bool origThere = false;
      WinInfo fresh = null;
      foreach (WinInfo w in after)
      {
        if (w.Hwnd == ent.Hwnd) origThere = true;
        else if (!beforeSnapshot.Contains(w.Hwnd))
        {
          if (fresh == null || (w.Active && !fresh.Active)) fresh = w;
        }
      }
      if (fresh != null) target = fresh.Hwnd;
      else if (!origThere)
      {
        WinInfo act = null;
        foreach (WinInfo w in after) { if (w.Active) act = w; }
        if (act == null && after.Count > 0) act = after[0];
        if (act == null)
        {
          return "{\"id\":" + id + ",\"ok\":true," + baseFields + ",\"refreshed\":false,\"note\":\"动作已执行；原窗口已关闭，当前没有可见窗口。\"}";
        }
        target = act.Hwnd;
      }
      TreeResult tr = BuildTree(target, 18, 220, "", false, 12000);
      return "{\"id\":" + id + ",\"ok\":true," + baseFields + ",\"refreshed\":true,\"hwnd\":" + target + ",\"printed\":" + tr.Printed + ",\"truncated\":" + (tr.Truncated ? "true" : "false") + ",\"text\":" + Js(tr.Text) + "}";
    }

    static HashSet<long> beforeSnapshot = new HashSet<long>();

    public static void SnapshotWindows()
    {
      beforeSnapshot = new HashSet<long>();
      foreach (WinInfo w in GetWindows()) beforeSnapshot.Add(w.Hwnd);
    }

    static string DoClick(AutomationElement el)
    {
      object pat = null;
      if (el.TryGetCurrentPattern(InvokePattern.Pattern, out pat))
      {
        ((InvokePattern)pat).Invoke();
        return "invoked";
      }
      if (el.TryGetCurrentPattern(TogglePattern.Pattern, out pat))
      {
        ((TogglePattern)pat).Toggle();
        return "toggled";
      }
      if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pat))
      {
        ((SelectionItemPattern)pat).Select();
        return "selected";
      }
      if (el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pat))
      {
        ExpandCollapsePattern ecp = (ExpandCollapsePattern)pat;
        if (ecp.Current.ExpandCollapseState == ExpandCollapseState.Expanded) ecp.Collapse();
        else ecp.Expand();
        return "expand_collapse";
      }
      try
      {
        el.SetFocus();
      }
      catch { }
      throw new InvalidOperationException("该控件没有 Invoke/Toggle/Select/ExpandCollapse 模式，坐标点击请改用 click 工具（见 bounds）。可用模式：" + PatternNames(el));
    }
  }
}
'@
Add-Type -TypeDefinition $source -ReferencedAssemblies 'System','System.Core','UIAutomationClient','UIAutomationTypes','WindowsBase'
function Get-Field($obj, $name, $default) {
  if ($null -eq $obj) { return $default }
  $prop = $obj.PSObject.Properties[$name]
  if ($null -eq $prop -or $null -eq $prop.Value) { return $default }
  return $prop.Value
}
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $line = $line.Trim()
  if ($line.Length -eq 0) { continue }
  $resp = ''
  try {
    $json = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line))
    $req = ConvertFrom-Json $json
    $id = [int](Get-Field $req 'id' 0)
    $method = [string](Get-Field $req 'method' '')
    $p = Get-Field $req 'params' $null
    if ($method -eq 'ping') {
      $resp = [DshOrbUia.Engine]::Ping($id)
    } elseif ($method -eq 'windows') {
      $resp = [DshOrbUia.Engine]::Windows($id)
    } elseif ($method -eq 'tree') {
      $hwnd = [long](Get-Field $p 'hwnd' 0)
      $depth = [int](Get-Field $p 'depth' 18)
      $limit = [int](Get-Field $p 'limit' 220)
      $filter = [string](Get-Field $p 'filter' '')
      $raw = [bool](Get-Field $p 'raw' $false)
      $maxChars = [int](Get-Field $p 'maxChars' 12000)
      $resp = [DshOrbUia.Engine]::Tree($id, $hwnd, $depth, $limit, $filter, $raw, $maxChars)
    } elseif ($method -eq 'secure_regions') {
      $hwnd = [long](Get-Field $p 'hwnd' 0)
      $resp = [DshOrbUia.Engine]::SecureRegions($id, $hwnd)
    } elseif ($method -eq 'act') {
      $refName = [string](Get-Field $p 'ref' '')
      $action = [string](Get-Field $p 'action' '')
      $hasValue = $false
      $value = ''
      if ($null -ne $p) { $vp = $p.PSObject.Properties['value']; if ($null -ne $vp -and $null -ne $vp.Value) { $hasValue = $true; $value = [string]$vp.Value } }
      $hasNumber = $false
      $number = 0.0
      if ($null -ne $p) { $np = $p.PSObject.Properties['number']; if ($null -ne $np -and $null -ne $np.Value) { $hasNumber = $true; $number = [double]$np.Value } }
      $refresh = [bool](Get-Field $p 'refresh' $true)
      $settle = [int](Get-Field $p 'settle' 350)
      [DshOrbUia.Engine]::SnapshotWindows()
      $resp = [DshOrbUia.Engine]::Act($id, $refName, $action, $value, $hasValue, $number, $hasNumber, $refresh, $settle)
    } else {
      $resp = '{"id":' + $id + ',"ok":false,"code":"unknown_method","error":"unknown method"}'
    }
  } catch {
    $m = $_.Exception.Message
    $m = $m.Replace('\','\\').Replace('"','\"').Replace([string][char]13,'\r').Replace([string][char]10,'\n')
    $resp = '{"id":0,"ok":false,"code":"helper_error","error":"' + $m + '"}'
  }
  [Console]::Out.WriteLine($resp)
  [Console]::Out.Flush()
}
`;
