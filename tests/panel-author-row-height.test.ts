import { test, expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { root } from "../scripts/check-qml.ts";
import { createIsolatedEnv } from "../scripts/isolated-env.ts";

const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
const panel = () => readFileSync(join(root, String(manifest.entryPoints.panel)), "utf8");

function qmlTestRunner(): string | null {
  const onPath = Bun.which("qmltestrunner");
  if (onPath) return onPath;
  return existsSync("/usr/lib/qt6/bin/qmltestrunner") ? "/usr/lib/qt6/bin/qmltestrunner" : null;
}

function runHeightSuite(runner: string, font: { family: string; body: number; bodySmall: number; heading: number }) {
  const scratch = mkdtempSync(join(tmpdir(), "omastoic-row-height-"));
  try {
    const write = (rel: string, content: string) => {
      const full = join(scratch, rel);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, content);
    };

    write("MockQuickshell/qmldir", "module MockQuickshell\nPlaceholder 1.0 Placeholder.qml\n");
    write("MockQuickshell/Placeholder.qml", "import QtQuick\nQtObject {}\n");

    write("MockQuickshell/Io/qmldir", "module MockQuickshell.Io\nProcess 1.0 Process.qml\nStdioCollector 1.0 StdioCollector.qml\n");
    write(
      "MockQuickshell/Io/Process.qml",
      `import QtQuick
Item {
  property var command: []
  property bool running: false
  property bool stdinEnabled: false
  property QtObject stdout: null
  property QtObject stderr: null
  signal exited(int exitCode)
}
`,
    );
    write(
      "MockQuickshell/Io/StdioCollector.qml",
      `import QtQuick
QtObject {
  property bool waitForEnd: true
  property string text: ""
  signal streamFinished()
}
`,
    );

    write("MockQuickshell/Wayland/qmldir", "module MockQuickshell.Wayland\nPanelWindow 1.0 PanelWindow.qml\n");
    write(
      "MockQuickshell/Wayland/PanelWindow.qml",
      `import QtQuick
Item {
  property color color: "transparent"
  property int exclusionMode: 0
}
`,
    );

    write("MockCommons/qmldir", "module MockCommons\nsingleton Style 1.0 Style.qml\nsingleton Color 1.0 Color.qml\n");
    write(
      "MockCommons/Style.qml",
      `pragma Singleton
import QtQuick
QtObject {
  property real cornerRadius: 6
  property var font: ({ family: ${JSON.stringify(font.family)}, body: ${font.body}, bodySmall: ${font.bodySmall}, heading: ${font.heading} })
  property var spacing: ({ popupPadding: 14 })
  function space(n) { return n }
}
`,
    );
    write(
      "MockCommons/Color.qml",
      `pragma Singleton
import QtQuick
QtObject {
  property color accent: "#7aa2f7"
  property color urgent: "#f7768e"
  property var menu: ({ scrim: "#80000000" })
  property var popups: ({ background: "#1a1b26", border: "#414868", text: "#c0caf5" })
}
`,
    );

    write(
      "MockUi/qmldir",
      "module MockUi\nButton 1.0 Button.qml\nTextField 1.0 TextField.qml\nNumberField 1.0 NumberField.qml\nPanelSeparator 1.0 PanelSeparator.qml\nPanelSectionHeader 1.0 PanelSectionHeader.qml\n",
    );
    write(
      "MockUi/Button.qml",
      `import QtQuick
Item {
  property string text: ""
  property bool selected: false
  property bool focusable: true
  property bool bordered: true
  property color foreground: "white"
  property color accent: "#7aa2f7"
  signal clicked()
  signal rightClicked()
  implicitWidth: 80
  implicitHeight: 32
}
`,
    );
    write(
      "MockUi/TextField.qml",
      `import QtQuick
import QtQuick.Controls as QQC
QQC.TextField {
  property color foreground: "white"
  implicitWidth: 200
  implicitHeight: 32
}
`,
    );
    write(
      "MockUi/NumberField.qml",
      `import QtQuick
Item {
  property string label: ""
  property int value: 60
  property int from: 5
  property int to: 3600
  property int stepSize: 5
  property color foreground: "white"
  property QtObject field: QtObject { property int value: 60; property bool activeFocus: false; property QtObject contentItem: QtObject { property string text: "60" } }
  signal modified(int value)
  implicitWidth: 80
  implicitHeight: 32
}
`,
    );
    write("MockUi/PanelSeparator.qml", 'import QtQuick\nRectangle { property color foreground: "white"; width: parent ? parent.width : 100; height: 1 }\n');
    write("MockUi/PanelSectionHeader.qml", 'import QtQuick\nText { property color foreground: "white"; width: parent ? parent.width : 100 }\n');

    const testPanelSource = panel()
      .replace(/^import Quickshell\.Io$/gm, "import MockQuickshell.Io")
      .replace(/^import Quickshell\.Wayland$/gm, "import MockQuickshell.Wayland")
      .replace(/^import Quickshell$/gm, "import MockQuickshell")
      .replace(/^import qs\.Commons as Commons$/gm, "import MockCommons as Commons")
      .replace(/^import qs\.Commons$/gm, "import MockCommons")
      .replace(/^import qs\.Ui$/gm, "import MockUi")
      .replace(/anchors\s*\{\s*top:\s*true;\s*bottom:\s*true;\s*left:\s*true;\s*right:\s*true\s*\}/, "anchors.fill: parent")
      .replace(/^\s*exclusionMode:.*$/gm, "")
      .replace(/^\s*WlrLayershell\..*$/gm, "");
    write("PanelUnderTest.qml", testPanelSource);

    write(
      "tst_author_row_height.qml",
      `import QtQuick
import QtTest

Item {
  id: harness
  width: 1000
  height: 800

  PanelUnderTest {
    id: panel
    anchors.fill: parent
  }

  TestCase {
    name: "AuthorRowHeight"
    when: windowShown

    function findAll(node, pred, out) {
      if (!out) out = []
      if (!node) return out
      if (pred(node)) out.push(node)
      var kids = node.children || []
      for (var i = 0; i < kids.length; i++) findAll(kids[i], pred, out)
      return out
    }

    function findOne(node, pred) {
      var list = findAll(node, pred)
      return list.length > 0 ? list[0] : null
    }

    function rowByName(accessibleName) {
      return findOne(panel, function(item) {
        return item.Accessible && item.Accessible.role === Accessible.CheckBox && item.Accessible.name === accessibleName
      })
    }

    function labelTexts(rowItem) {
      var nameText = findOne(rowItem, function(item) {
        return item.hasOwnProperty("elide") && item.text === rowItem.modelData.name
      })
      verify(nameText !== null)
      return findAll(nameText.parent, function(item) { return item.hasOwnProperty("elide") })
    }

    function test_author_rows_match_height_without_showing_empty_dates_and_keep_duplicates_distinct() {
      panel.opened = true
      var ok = panel.adoptState(JSON.stringify({
        settings: { authors: ["marcus", "cleanthes", "musonius", "hierocles", "hume-dates", "hume-plain"], interval: 60 },
        portraitFont: 8,
        portraitLine: 11.2,
        intervalApplied: true,
        custom: [],
        samples: [
          { slug: "marcus", name: "Marcus Aurelius", dates: "AD 121 – 180", custom: false, portrait: "⣿", citation: "II.1", text: "Begin." },
          { slug: "cleanthes", name: "Cleanthes", dates: "", custom: false, portrait: "⣿", citation: "Hymn", text: "Lead." },
          { slug: "musonius", name: "Musonius Rufus", dates: "c. AD 30 – 100", custom: true, portrait: "⣿", citation: "VI", text: "Train." },
          { slug: "hierocles", name: "Hierocles", dates: "", custom: true, portrait: "⣿", citation: "Elements", text: "Circles." },
          { slug: "hume-dates", name: "David Hume", dates: "1711 – 1776", custom: true, portrait: "⣿", citation: "Treatise", text: "Custom." },
          { slug: "hume-plain", name: "David Hume", dates: "", custom: true, portrait: "⣿", citation: "Enquiry", text: "Experience." },
        ],
      }))
      compare(ok, true)
      waitForRendering(panel)

      var marcus = rowByName("Marcus Aurelius")
      var cleanthes = rowByName("Cleanthes")
      var musonius = rowByName("Musonius Rufus")
      var hierocles = rowByName("Hierocles")
      var humeDates = rowByName("David Hume (hume-dates)")
      var humePlain = rowByName("David Hume (hume-plain)")
      verify(marcus && cleanthes && musonius && hierocles && humeDates && humePlain)

      // Every row in the list has the exact same height regardless of dates, custom actions, or duplicate names.
      var expectedHeight = marcus.height
      verify(expectedHeight > 0)
      var allRows = [marcus, cleanthes, musonius, hierocles, humeDates, humePlain]
      for (var i = 0; i < allRows.length; i++) {
        compare(allRows[i].height, expectedHeight, allRows[i].Accessible.name + " height")
        compare(allRows[i].implicitHeight, expectedHeight, allRows[i].Accessible.name + " implicitHeight")
      }

      // Unique authors without dates show only their name (no visible empty date line).
      var uniqueNoDates = [cleanthes, hierocles]
      for (var j = 0; j < uniqueNoDates.length; j++) {
        var texts = labelTexts(uniqueNoDates[j])
        compare(texts.length, 2)
        compare(texts[0].visible, true)
        compare(texts[1].visible, false)
        compare(texts[1].text, "")
        var nameCenter = texts[0].mapToItem(uniqueNoDates[j], 0, texts[0].height / 2).y
        verify(Math.abs(nameCenter - uniqueNoDates[j].height / 2) <= 1, uniqueNoDates[j].Accessible.name + " name centered")
      }

      // Duplicate names still show their slug (with or without dates) to stay distinguishable.
      var humeDatesTexts = labelTexts(humeDates)
      compare(humeDatesTexts[1].visible, true)
      compare(humeDatesTexts[1].text, "hume-dates · 1711 – 1776")

      var humePlainTexts = labelTexts(humePlain)
      compare(humePlainTexts[1].visible, true)
      compare(humePlainTexts[1].text, "hume-plain")

      // Adding dates to a previously dateless author (or clearing dates from one with dates) keeps the row height constant.
      ok = panel.adoptState(JSON.stringify({
        settings: { authors: ["marcus", "musonius", "hierocles"], interval: 60 },
        portraitFont: 8,
        portraitLine: 11.2,
        intervalApplied: true,
        custom: [],
        samples: [
          { slug: "marcus", name: "Marcus Aurelius", dates: "AD 121 – 180", custom: false, portrait: "⣿", citation: "II.1", text: "Begin." },
          { slug: "musonius", name: "Musonius Rufus", dates: "", custom: true, portrait: "⣿", citation: "VI", text: "Train." },
          { slug: "hierocles", name: "Hierocles", dates: "2nd c. AD", custom: true, portrait: "⣿", citation: "Elements", text: "Circles." },
        ],
      }))
      compare(ok, true)
      waitForRendering(panel)

      var marcusAfter = rowByName("Marcus Aurelius")
      var musoniusAfter = rowByName("Musonius Rufus")
      var hieroclesAfter = rowByName("Hierocles")
      verify(marcusAfter && musoniusAfter && hieroclesAfter)
      compare(marcusAfter.height, expectedHeight)
      compare(musoniusAfter.height, expectedHeight)
      compare(hieroclesAfter.height, expectedHeight)
      compare(labelTexts(musoniusAfter)[1].visible, false)
      compare(labelTexts(musoniusAfter)[1].text, "")
      compare(labelTexts(hieroclesAfter)[1].visible, true)
      compare(labelTexts(hieroclesAfter)[1].text, "2nd c. AD")
    }
  }
}
`,
    );

    const isolated = createIsolatedEnv({ prefix: "omastoic-row-height-env-", noSystemctl: true });
    let run;
    try {
      run = Bun.spawnSync(
        [runner, "-input", join(scratch, "tst_author_row_height.qml"), "-import", scratch],
        {
          env: { ...isolated.env, QT_QPA_PLATFORM: "offscreen" },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
    } finally {
      isolated.cleanup();
    }
    const combined = `${run.stdout.toString()}\n${run.stderr.toString()}`;
    expect(run.exitCode, combined).toBe(0);
    expect(combined, combined).toContain("3 passed, 0 failed");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

test("author rows without dates match the height of rows with dates across font sizes", () => {
  const runner = qmlTestRunner();
  if (!runner) {
    console.log("skipping Qt Quick author row height test: qmltestrunner is not installed");
    return;
  }

  // Standard theme scale (buttons taller than two small lines on bundled rows).
  runHeightSuite(runner, { family: "sans-serif", body: 14, bodySmall: 12, heading: 18 });
  // Larger font scale (two text lines taller than Edit/Remove buttons on custom rows).
  runHeightSuite(runner, { family: "sans-serif", body: 18, bodySmall: 16, heading: 22 });
});
