// 表示启用严格模式运行代码，为了编写安全可靠
'use strict';

// require 是 Node.js 中用来导入模块的函数。在这里它被用来导入 obsidian 模块,obsidian 模块中包含了这个插件需要使用的 Obsidian API。
const obsidian = require('obsidian');

const DEFAULT_DAILY_NOTE_FORMAT = "YYYY-MM-DD";

function shouldUsePeriodicNotesSettings(periodicity) {
  const periodicNotes = window.app.plugins.getPlugin("periodic-notes");
  return periodicNotes && periodicNotes.settings?.[periodicity]?.enabled;
}

/**
 * 读取日记插件的设置（优先 periodic-notes，其次内置 daily-notes），
 * 与创建日记时的行为保持一致。
 */
function getDailyNoteSettings() {
  try {
    const { internalPlugins, plugins } = window.app;
    if (shouldUsePeriodicNotesSettings("daily")) {
      const { format, folder, template } = plugins.getPlugin("periodic-notes")?.settings?.daily || {};
      return {
        format: format || DEFAULT_DAILY_NOTE_FORMAT,
        folder: folder?.trim() || "",
        template: template?.trim() || "",
      };
    }
    const { folder, format, template } = internalPlugins?.getPluginById("daily-notes")?.instance?.options || {};
    return {
      format: format || DEFAULT_DAILY_NOTE_FORMAT,
      folder: folder?.trim() || "",
      template: template?.trim() || "",
    };
  }
  catch (err) {
    console.info("No custom daily note settings found!", err);
  }
}

/**
 * dateUID is a way of weekly identifying daily/weekly/monthly notes.
 * They are prefixed with the granularity to avoid ambiguity.
 */
function getDateUID(date, granularity = "day") {
  const ts = date.clone().startOf(granularity).format();
  return `${granularity}-${ts}`;
}

function getDateFromFile(file) {
  const { format } = getDailyNoteSettings();
  const noteDate = window.moment(file.basename, format.split("/").pop(), true);
  if (!noteDate.isValid()) {
    return null;
  }
  return noteDate;
}

class DailyNotesFolderMissingError extends Error {
}

function getDailyNote(date, dailyNotes) {
  return dailyNotes[getDateUID(date, "day")] ?? null;
}

function getAllDailyNotes() {
  /**
   * Find all daily notes in the daily note folder
   */
  const { vault } = window.app;
  const { folder } = getDailyNoteSettings();
  const dailyNotesFolder = vault.getAbstractFileByPath(obsidian.normalizePath(folder));
  if (!dailyNotesFolder) {
    throw new DailyNotesFolderMissingError("Failed to find daily notes folder");
  }
  const dailyNotes = {};
  obsidian.Vault.recurseChildren(dailyNotesFolder, (note) => {
    if (note instanceof obsidian.TFile) {
      const date = getDateFromFile(note);
      if (date) {
        const dateString = getDateUID(date, "day");
        dailyNotes[dateString] = note;
      }
    }
  });
  return dailyNotes;
}

class UndoModal extends obsidian.Modal {
  constructor(plugin) {
    super(plugin.app);
    this.plugin = plugin;
  }

  async parseDay(day) {
    const { file, oldContent } = day;
    let currentContent = await this.plugin.app.vault.read(file);

    const oldContentLineCount = oldContent.split('\n').length;
    const currentContentLineCount = currentContent.split('\n').length;
    const diff = Math.abs(oldContentLineCount - currentContentLineCount);

    let s = '';
    if (oldContentLineCount > currentContentLineCount) {
      s = `- ${file.basename}.${file.extension}: add ${diff} line${diff > 1 ? 's' : ''}.`;
    } else if (oldContentLineCount < currentContentLineCount) {
      s = `- ${file.basename}.${file.extension}: remove ${diff} line${diff > 1 ? 's' : ''}.`;
    } else {
      if (oldContent === currentContent) {
        s = `- ${file.basename}.${file.extension}: will not be modified.`;
      } else {
        s = `- ${file.basename}.${file.extension}: will be modified to its previous state, with the same number of lines (but different content).`;
      }
    }

    return s
  }

  async confirmUndo(undoHistoryInstance) {
    if (undoHistoryInstance.today.file !== undefined) {
      await this.plugin.app.vault.modify(undoHistoryInstance.today.file, undoHistoryInstance.today.oldContent);
    }
    if (undoHistoryInstance.previousDay.file !== undefined) {
      await this.plugin.app.vault.modify(undoHistoryInstance.previousDay.file, undoHistoryInstance.previousDay.oldContent);
    }
    this.plugin.undoHistory = [];
  }

  async onOpen() {
    let { contentEl, plugin } = this;
    contentEl.createEl('h4', { text: '撤销移动待办事项' });//Undo last rollover
    contentEl.createEl('div', { text: '将所涉及的两篇日记恢复到移动前的状态，移动待办事项后额外进行的内容修改也将不会被保留。' });//A single rollover command can be undone, which will load the state of the two files modified (or 1 if the delete option is toggled off) before the rollover first occured. Any text you may have added from those file(s) during that time may be deleted.
    contentEl.createEl('p', { text: '' });//增加空行提升美观度
    contentEl.createEl('div', { text: '只能在移动后的 2分钟 内进行撤销操作，重启 Obsidian 同样无法进行撤销操作。' });//Note that rollover actions can only be undone for up to 2 minutes after the command occured, and will be removed from history if the app closes.

    contentEl.createEl('h4', { text: '撤销会造成:' });//Changes made with undo
    const undoHistoryInstance = plugin.undoHistory[0];
    let modTextArray = [];
    if (undoHistoryInstance.today.file !== undefined) {
      modTextArray.push(await this.parseDay(undoHistoryInstance.today));
    }
    if (undoHistoryInstance.previousDay.file !== undefined) {
      modTextArray.push(await this.parseDay(undoHistoryInstance.previousDay));
    }
    modTextArray.forEach(txt => {
      contentEl.createEl('div', { text: txt });
    });

    contentEl.createEl('p', { text: '' });//增加空行提升美观度

    new obsidian.Setting(contentEl)
      .addButton(button => button
        .setButtonText('确定')//Confirm Undo
        .onClick(async (e) => {
          await this.confirmUndo(undoHistoryInstance);
          this.close();
        })
      );
  }

  onClose() {
    let { contentEl } = this;
    contentEl.empty();
  }
}

const DEFAULT_FALLBACK_HEADING = "### 📌 其他";

class RolloverSettingTab extends obsidian.PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  async getTemplateHeadings() {
    const { template } = getDailyNoteSettings();
    if (!template) return [];

    let file = this.app.vault.getAbstractFileByPath(template);
    if (file === null) {
      file = this.app.vault.getAbstractFileByPath(template + ".md");
    }

    const templateContents = await this.app.vault.read(file);
    const allHeadings = Array.from(templateContents.matchAll(/#{1,} .*/g)).map(
      ([heading]) => heading
    );
    return allHeadings;
  }

  async display() {
    const templateHeadings = await this.getTemplateHeadings();

    this.containerEl.empty();
    new obsidian.Setting(this.containerEl)
      .setName("待办事项默认归属")//Todos Heading
      .setDesc("待办事项在移动到今日日记中时，如果没有找到之前相同的标题，则会自动被放到默认归属的标题下，该标题不存在时会在文末自动创建；None 代表直接放文末")
      .addDropdown((dropdown) => {
        const options = templateHeadings.reduce((acc, heading) => {
          acc[heading] = heading;
          return acc;
        }, {});
        options[DEFAULT_FALLBACK_HEADING] = `${DEFAULT_FALLBACK_HEADING}（不存在时自动创建）`;
        options.none = "None";
        return dropdown
          .addOptions(options)
          .setValue(this.plugin?.settings.templateHeading)
          .onChange((value) => {
            this.plugin.settings.templateHeading = value;
            this.plugin.saveSettings();
          });
      });

    new obsidian.Setting(this.containerEl)
      .setName("删除之前日记中未完成的待办事项")
      .setDesc(
        `
        开启后，移动到今日的待办事项，会从之前的日记中删除。如果关闭，待办事项则是从之前的日记中复制到今日，之前的日记中仍会存在有相应的未完成的待办事项。
        `//When enabled, todos will be moved to today's Daily Note and removed from the previous Daily Note. If disabled, todos will be copied from the previous Daily Note to today's Daily Note, and the previous Daily Note will still retain the corresponding incomplete todos.
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.deleteOnComplete || false)
          .onChange((value) => {
            this.plugin.settings.deleteOnComplete = value;
            this.plugin.saveSettings();
          })
      );

    new obsidian.Setting(this.containerEl)
      .setName("删除空的待办事项")//Remove empty todos in rollover
      .setDesc(
        `开启后，空的待办事项不会被移动到今日的日记中。`//If you have empty todos, they will not be rolled over to the next day.
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.removeEmptyTodos || false)
          .onChange((value) => {
            this.plugin.settings.removeEmptyTodos = value;
            this.plugin.saveSettings();
          })
      );

    new obsidian.Setting(this.containerEl)
      .setName("移动代办事项的子内容")//Roll over children of todos
      .setDesc(
        `
        开启后，未完成待办事项的所有子内容都会跟随进行移动。如果关闭，则只会移动待办事项和子待办事项，其他类型的子内容不会进行移动。
        `//When enabled, all sub-content of incomplete todos will be moved along with them. If disabled, only todos and sub-todos will be moved, while other types of sub-content will not be moved.
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.rolloverChildren || false)
          .onChange((value) => {
            this.plugin.settings.rolloverChildren = value;
            this.plugin.saveSettings();
          })
      );
  }
}

class TodoParser {
  // List of strings that include the Markdown content
  //数组类型,用于存储待解析的Markdown内容,每一项是一个字符串
  #lines;

  // Boolean that encodes whether nested items should be rolled over
  //布尔类型,表示是否需要解析嵌套的待办项
  #withChildren;

  //当使用new关键字创建类的实例时,会自动调用constructor方法,会接收lines和withChildren两个参数，将参数值赋值给类的私有属性this.#lines和this.#withChildren，以此来进行类的初始化
  constructor(lines, withChildren) {
    this.#lines = lines;
    this.#withChildren = withChildren;
  }

  // Returns true if string s is a todo-item
  // 使用正则表达式定义待办事项格式，- [x]已完成的待办事项不会进行匹配
  // test()方法检测字符串是否符合该格式
  // 返回true或false判断是否是待办事项
  #isTodo(s) {
    const r = /\s*- \[ \].*/;
    return r.test(s);
  }

  // Returns true if line after line-number `l` is a nested item
  //判断是否有子项
  #hasChildren(l) {
    if (l + 1 >= this.#lines.length) {
      return false;
    }
    const indCurr = this.#getIndentation(l);
    const indNext = this.#getIndentation(l + 1);
    if (indNext > indCurr) {
      return true;
    }
    return false;
  }

  // Returns a list of strings that are the nested items after line `parentLinum`
  //获取子项内容
  #getChildren(parentLinum) {
    const children = [];
    let nextLinum = parentLinum + 1;
    while (this.#isChildof(parentLinum, nextLinum)) {
      children.push(this.#lines[nextLinum]);
      nextLinum++;
    }
    return children;
  }

  // Returns true if line `linum` has more indentation than line `parentLinum`
  //判断是否为某项的子项
  #isChildof(parentLinum, linum) {
    if (parentLinum >= this.#lines.length || linum >= this.#lines.length) {
      return false;
    }
    return this.#getIndentation(linum) > this.#getIndentation(parentLinum);
  }

  // Returns the number of whitespace-characters at beginning of string at line `l`
  #getIndentation(l) {
    return this.#lines[l].search(/\S/);
  }

  /////////////////下面是魔改的功能/////////////////////
  #isHeading(line) {
    //检查这一行是不是以#号开头的标题，如果是就返回true
    const headingRegex = /^#+\s/;
    return headingRegex.test(line);
  }

  #isIgnoredHeading(line) {
    // 所见所得所感下的待办不参与滚动
    return line.includes("所见所得所感");
  }

  getTodos() {
    let todos = [];
    let currentHeading = "";
    let currentIgnored = false;
    for (let l = 0; l < this.#lines.length; l++) {
      const line = this.#lines[l];
      if (this.#isHeading(line)) {
        currentHeading = line.trim();//如果当前行是标题行，就把标题存到currentHeading中
        currentIgnored = this.#isIgnoredHeading(currentHeading);
      }
      else if (!currentIgnored && this.#isTodo(line)) {//如果不是标题行，且不在忽略标题下，就把当前内容放到todo中，并匹配到currentHeading
        todos.push({ todo: line, heading: currentHeading });
        if (this.#withChildren && this.#hasChildren(l)) {
          const cs = this.#getChildren(l);
          todos = [...todos, ...cs.map(child => ({ todo: child, heading: currentHeading }))];
          l += cs.length;
        }
      }
    }
    return todos;
  }
  /////////////////上面是魔改的功能/////////////////////


}








// Utility-function that acts as a thin wrapper around `TodoParser`
//定义了一个工具函数有两个参数，然后不需要外部直接创建TodoParser实例就可以直接调用getTodos的方法，由于没有额外的逻辑所以是个非常简单的封装
const getTodos = ({ lines, withChildren = false }) => {
  const todoParser = new TodoParser(lines, withChildren);
  return todoParser.getTodos();
};

const MAX_TIME_SINCE_CREATION = 5000; // 5 seconds

class RolloverTodosPlugin extends obsidian.Plugin {
  async loadSettings() {
    const DEFAULT_SETTINGS = {
      templateHeading: "none",
      deleteOnComplete: false,
      removeEmptyTodos: false,
      rolloverChildren: false,
    };
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  isDailyNotesEnabled() {
    const dailyNotesPlugin = this.app.internalPlugins?.plugins?.["daily-notes"];
    const dailyNotesEnabled = dailyNotesPlugin && dailyNotesPlugin.enabled;

    const periodicNotesPlugin = this.app.plugins.getPlugin("periodic-notes");
    const periodicNotesEnabled =
      periodicNotesPlugin && periodicNotesPlugin.settings?.daily?.enabled;

    return dailyNotesEnabled || periodicNotesEnabled;
  }

  getLastDailyNote() {
    const { moment } = window;
    let { folder, format } = getDailyNoteSettings();

    folder = this.getCleanFolder(folder);
    folder = folder.length === 0 ? folder : folder + "/";

    const todayStart = moment().startOf("day");
    const candidates = [];

    for (const file of this.app.vault.getMarkdownFiles()) {
      if (folder && !file.path.startsWith(folder)) continue;
      const fileMoment = this.getFileMoment(file, folder, format);
      if (!fileMoment.isValid()) continue;
      if (!fileMoment.isBefore(todayStart, "day")) continue;
      candidates.push({ file, time: fileMoment.valueOf() });
    }

    if (candidates.length === 0) return undefined;
    candidates.sort((a, b) => b.time - a.time);
    return candidates[0].file;
  }

  getFileMoment(file, folder, format) {
    let path = file.path;

    if (path.startsWith(folder)) {
      // Remove length of folder from start of path
      path = path.substring(folder.length);
    }

    if (path.endsWith(`.${file.extension}`)) {
      // Remove length of file extension from end of path
      path = path.substring(0, path.length - file.extension.length - 1);
    }

    return window.moment(path, format);
  }

  // 这个方法getAllUnfinishedTodos是用来获取某个文件中所有未完成的待办事项的。
  // 用this.app.vault.read()异步读取传入的file文件内容,读取结果赋值到dn。
  // 将dn内容按行分隔符(\r\n|\r|\n)分隔成数组dnLines。
  // 调用getTodos方法,传入的参数是:
  // lines: dnLines,即文件内容的行数组
  // withChildren: 从设置this.settings.rolloverChildren获取,表示是否包含嵌套的待办事项
  // getTodos会遍历lines数组,根据待办事项的格式"- [ ] "来判断是否是待办事项,并返回所有未完成(中括号内为空格)的待办事项。
  // 最后这个方法返回getTodos的结果,也就是文件file中解析出的所有未完成的待办事项数组。
  async getAllUnfinishedTodos(file) {
    const dn = await this.app.vault.read(file);
    const dnLines = dn.split(/\r?\n|\r|\n/g);

    return getTodos({
      lines: dnLines,
      withChildren: this.settings.rolloverChildren,
    });
  }

  getCleanFolder(folder) {
    // Check if user defined folder with root `/` e.g. `/dailies`
    if (folder.startsWith("/")) {
      folder = folder.substring(1);
    }

    // Check if user defined folder with trailing `/` e.g. `dailies/`
    if (folder.endsWith("/")) {
      folder = folder.substring(0, folder.length - 1);
    }

    return folder;
  }


  deleteEmptyTitles(content, preserveHeadings = new Set()) {
    let lines = content.split('\n').reverse();
    let contentFlag = false;  // 判断当前标题是否有内容
    let headingLevel = 0;  // 当前标题的 heading 级别
    let endspace = true;  //判断当前空内容行是否为标题下内容的最后一行，true 的话代表当前行是最后一行
    let droppedBlanks = 0;  // 已删除的连续空行数，用于保留模板标题后的空行
    let newLines = [];
    for (const line of lines) {
      let trimmed = line.trim();
      const headingMatch = trimmed.match(/^(#{1,6})\s/);
      if (headingMatch) {  // 当前是标题行，排除 #tag 之类的标签行
        let level = headingMatch[1].length;
        endspace = true;  //重置最后一行空标记的标记符
        if (preserveHeadings.has(trimmed)) {
          // 模板里的分类标题即使为空也保留，避免昨日日记骨架被清空
          if (droppedBlanks > 0) newLines.push('');
          droppedBlanks = 0;
          headingLevel = level;
          contentFlag = false;
          newLines.push(line);
          continue;
        }
        if (contentFlag) {
          // 当前标题下有内容，我们从一个新的标题开始
          headingLevel = level;
          contentFlag = false;
          newLines.push(line);
        } else {
          if (level >= headingLevel) {
            // The heading is empty and has the same or higher level as the current heading, so we delete it
            //标题下没内容，且与当前标题具有相同或更高的级别，因此我们删除它，返回null；
            newLines.push(null);
          } else {
            // The heading is empty but has a lower level than the current heading, so we start a new heading
            //标题下没内容，但级别低于当前标题，因此我们开始一个新的标题headingLevel=level；
            headingLevel = level;
            newLines.push(line);
          }
        }
      } else {  // 这行不是标题
        if (trimmed.length > 0) {
          // 该行不是空的，因此它是当前标题的内容
          contentFlag = true;
          endspace = false; // 后面的空行不用删除，直到检测到标题为止
          droppedBlanks = 0;
          newLines.push(line);
        } else if (endspace) {
          droppedBlanks++;
          newLines.push(null);  //下面都没有内容，则删除这一空行
        } else {
          newLines.push(line);
        }
      }
    }
    // 删除已删除的行，恢复到原来的顺序
    let newValue = newLines.filter(line => line !== null).reverse().join('\n');
    return newValue;
  }

  // 删除当前笔记中的空标题的函数  
  deleteViewDocEmptyTitles() {
    const view = this.app.workspace.getActiveViewOfType(obsidian.MarkdownView);
    if (!view) {
      new obsidian.Notice('当前功能只在编辑视图有效.');
      return;
    }
    const editor = view.editor;
    const content = editor.getValue();
    const newContent = this.deleteEmptyTitles(content);
    if (newContent === content) {
      new obsidian.Notice('没有需要删除的空标题.');
      return;
    }
    const lastLine = editor.lastLine();
    // 用 transaction 整篇替换，保留 Obsidian 的撤销历史
    editor.transaction({
      changes: [{
        from: { line: 0, ch: 0 },
        to: { line: lastLine, ch: editor.getLine(lastLine).length },
        text: newContent,
      }],
    });
    new obsidian.Notice('空标题已经被删除.');
  }


  async rollover(file = undefined) {
    /*** First we check if the file created is actually a valid daily note ***/
    let { folder, format } = getDailyNoteSettings();
    let ignoreCreationTime = false;

    // Rollover can be called, but we need to get the daily file
    if (file === undefined) {
      const allDailyNotes = getAllDailyNotes();
      file = getDailyNote(window.moment(), allDailyNotes);
      ignoreCreationTime = true;
    }
    if (!file) return;

    folder = this.getCleanFolder(folder);

    // is a daily note
    if (!file.path.startsWith(folder)) return;

    // is today's daily note
    const today = new Date();
    const todayFormatted = window.moment(today).format(format);
    const filePathConstructed = `${folder}${folder === "" ? "" : "/"
      }${todayFormatted}.${file.extension}`;
    if (filePathConstructed !== file.path) return;

    // was just created
    if (
      today.getTime() - file.stat.ctime > MAX_TIME_SINCE_CREATION &&
      !ignoreCreationTime
    )
      return;

    /*** Next, if it is a valid daily note, but we don't have daily notes enabled, we must alert the user ***/
    if (!this.isDailyNotesEnabled()) {
      new obsidian.Notice(
        "Daily Todos：请先启用日记.",//RolloverTodosPlugin unable to rollover unfinished todos: Please enable Daily Notes, or Periodic Notes (with daily notes enabled)
        10000
      );
    } else {
      const { templateHeading, deleteOnComplete, removeEmptyTodos } =
        this.settings;

      // check if there is a daily note from yesterday
      const lastDailyNote = this.getLastDailyNote();
      if (!lastDailyNote) return;

      // get unfinished todos from yesterday, if exist
      let todos_yesterday = await this.getAllUnfinishedTodos(lastDailyNote);

      // setup undo history
      let undoHistoryInstance = {
        previousDay: {
          file: undefined,
          oldContent: "",
        },
        today: {
          file: undefined,
          oldContent: "",
        },
      };

      if (todos_yesterday.length === 0) {
        //2024-03-13增加了如果昨天没有todo，则会删除昨天的对应的空标题
        let lastDailyNoteContent = await this.app.vault.read(lastDailyNote);
        const modifiedContent = this.deleteEmptyTitles(lastDailyNoteContent, this.templateHeadings);
        if (modifiedContent !== lastDailyNoteContent) {
          await this.app.vault.modify(lastDailyNote, modifiedContent);
        }
        //2024-03-13

        return;
      }



      // Potentially filter todos from yesterday for today
      //如果未开启removeEmptyTodos，则直接将todos_yesterday赋值给todos_today
      //如果开启了，需要对todos_yesterday的待办内容进行过滤只保留其中有内容的待办然后合并给todos_today
      //todosAdded被用来统计将被转移到今日待办的有效待办事项数量，用于通知用户有多少待办被转移
      let todosAdded = 0;//未完成待办数
      let emptiesToNotAddToTomorrow = 0;//完成待办数
      let todos_today = !removeEmptyTodos ? todos_yesterday : [];//如果 removeEmptyTodos 为 false,则todos_today直接赋值为todos_yesterday,即不做过滤。true,则todos_today初始化为空数组[]
      if (removeEmptyTodos) {
        todos_yesterday.forEach((line) => {
          const trimmedLine = (line.todo || "").trim();//先做空值检查,保证trim可以正常调用，然后使用trim去除两端空白
          if (trimmedLine !== "- [ ]" && trimmedLine !== "- [  ]") {
            todos_today.push(line);
            todosAdded++;
          } else {
            emptiesToNotAddToTomorrow++;
          }
        });
      } else {
        todosAdded = todos_yesterday.length;
      }

      // get today's content and modify it
      const templateHeadingSelected = templateHeading !== "none";

      if (todos_today.length > 0) {
        let dailyNoteContent = await this.app.vault.read(file);// 首先获取今日记文件内容存到dailyNoteContent。

        // 构建撤销操作的历史undoHistoryInstance,存储今日记原始内容
        undoHistoryInstance.today = {
          file: file,
          oldContent: `${dailyNoteContent}`,
        };

        // 按标题分组，每个标题只做一次整篇替换，避免 O(todos × 文件长度) 的重复拷贝
        const groups = new Map();
        for (const item of todos_today) {
          if (!item.heading) continue;
          if (!groups.has(item.heading)) groups.set(item.heading, []);
          groups.get(item.heading).push(item.todo);
        }

        const missingHeadings = new Set();
        for (const [heading, items] of groups) {
          if (dailyNoteContent.includes(heading)) {
            const block = `\n${items.join("\n")}`;
            dailyNoteContent = dailyNoteContent.replace(heading, `${heading}${block}`);
          } else {
            missingHeadings.add(heading);
          }
        }

        // 没有对应标题的待办，保持原顺序回退到默认归属标题；找不到默认标题则在文末自动创建一个
        const fallback = todos_today
          .filter((item) => !item.heading || missingHeadings.has(item.heading))
          .map((item) => item.todo);
        if (fallback.length > 0) {
          const block = `\n${fallback.join("\n")}`;
          if (templateHeadingSelected && dailyNoteContent.includes(templateHeading)) {
            dailyNoteContent = dailyNoteContent.replace(templateHeading, `${templateHeading}${block}`);
          } else if (templateHeadingSelected) {
            // 文末新建默认标题来收纳，避免和 yaml 元数据冲突
            dailyNoteContent = `${dailyNoteContent.replace(/\s+$/, "")}\n\n${templateHeading}${block}\n`;
          } else {
            dailyNoteContent += block;//没有设置默认标题则放末尾
          }
        }
        await this.app.vault.modify(file, dailyNoteContent);//最后用修改后的内容覆盖今日记文件
      }



      // if deleteOnComplete, get yesterday's content and modify it
      if (deleteOnComplete) {
        let lastDailyNoteContent = await this.app.vault.read(lastDailyNote);
        undoHistoryInstance.previousDay = {
          file: lastDailyNote,
          oldContent: `${lastDailyNoteContent}`,
        };
        const todoSet = new Set(todos_yesterday.map((todos) => todos.todo));
        const lines = lastDailyNoteContent.split("\n").filter((line) => !todoSet.has(line));

        const modifiedContent = this.deleteEmptyTitles(lines.join("\n"), this.templateHeadings);
        await this.app.vault.modify(lastDailyNote, modifiedContent);

      }





      // Let user know rollover has been successful with X todos
      const todosAddedString =
        todosAdded === 0
          ? ""
          : `- ${todosAdded} 待办事项 被处理.`;//- ${todosAdded} todo${todosAdded > 1 ? "s" : ""} rolled over.
      const emptiesToNotAddToTomorrowString =
        emptiesToNotAddToTomorrow === 0
          ? ""
          : deleteOnComplete
            ? `- ${emptiesToNotAddToTomorrow} 空待办事项${emptiesToNotAddToTomorrow > 1 ? "s" : ""} 被移除.`//- ${emptiesToNotAddToTomorrow} empty todo${emptiesToNotAddToTomorrow > 1 ? "s" : ""} removed.
            : "";
      const part2 = `${todosAddedString}${todosAddedString.length > 0 ? " " : ""
        }`;
      const part3 = `${emptiesToNotAddToTomorrowString}${emptiesToNotAddToTomorrowString.length > 0 ? " " : ""
        }`;

      let allParts = [part2, part3];
      let nonBlankLines = [];
      allParts.forEach((part) => {
        if (part.length > 0) {
          nonBlankLines.push(part);
        }
      });

      const message = nonBlankLines.join("\n");
      if (message.length > 0) {
        new obsidian.Notice(message, 4000 + message.length * 3);
      }
      this.undoHistoryTime = new Date();
      if (undoHistoryInstance.today.file !== undefined || undoHistoryInstance.previousDay.file !== undefined) {
        this.undoHistory = [undoHistoryInstance];
      } else {
        this.undoHistory = [];
      }
    }
  }

  async loadTemplateHeadings() {
    const { template } = getDailyNoteSettings();
    this.templateHeadings = new Set();
    this.templateFile = null;
    if (!template) return;

    let file = this.app.vault.getAbstractFileByPath(template);
    if (file === null) {
      file = this.app.vault.getAbstractFileByPath(template + ".md");
    }
    if (!file) return;

    this.templateFile = file;
    const templateContents = await this.app.vault.read(file);
    for (const heading of templateContents.matchAll(/^#{1,6} .*/gm)) {
      this.templateHeadings.add(heading[0].trim());
    }
  }

  async onload() {
    await this.loadSettings();
    this.undoHistory = [];
    this.undoHistoryTime = new Date();
    await this.loadTemplateHeadings();

    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        if (this.templateFile && file.path === this.templateFile.path) {
          this.loadTemplateHeadings();
        }
      })
    );

    this.addSettingTab(new RolloverSettingTab(this.app, this));

    this.registerEvent(
      this.app.vault.on("create", async (file) => {
        this.rollover(file);
      })
    );

    this.addCommand({
      id: "daily-todos",
      name: "移动待办事项",//Rollover Todos Now
      callback: () => {
        this.rollover();
      },
    });

    this.addCommand({
      id: "daily-todos-undo",
      name: "撤销移动待办事项",//Undo last rollover
      checkCallback: (checking) => {
        // no history, don't allow undo
        if (this.undoHistory.length > 0) {
          const now = window.moment();
          const lastUse = window.moment(this.undoHistoryTime);
          const diff = now.diff(lastUse, "seconds");
          // 2+ mins since use: don't allow undo
          if (diff > 2 * 60) {
            return false;
          }
          if (!checking) {
            new UndoModal(this).open();
          }
          return true;
        }
        return false;
      },
    });

    this.addRibbonIcon("remove-formatting", "Delete Empty Headings", async () => {
      this.deleteViewDocEmptyTitles();
    });
  }
}



module.exports = RolloverTodosPlugin;
