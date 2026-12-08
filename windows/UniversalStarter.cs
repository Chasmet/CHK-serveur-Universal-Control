// CHK Universal Control Windows launcher: actual offline-capable one-click native EXE.
// Installs Node and a second isolated Tailscale identity from authenticated release artifacts.
// No changes to the existing PC-SALON Tailscale configuration, Serve, Funnel or Godot files.
using System;
using System.IO;
using System.IO.Compression;
using System.Text;
using System.Text.RegularExpressions;
using System.Drawing;
using System.Net;
using System.Reflection;
using System.Diagnostics;
using System.Security.Cryptography;
using System.Threading;
using System.Windows.Forms;
using System.Web.Script.Serialization;
using Microsoft.Win32;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;

namespace CHKUniversalControl
{
    static class Program
    {
        [STAThread]
        static void Main(string[] args)
        {
            if (Array.IndexOf(args, "--self-test") >= 0)
            {
                try { MainPanel.SelfTest(); Environment.Exit(0); }
                catch (Exception e) { Console.Error.WriteLine(e.Message); Environment.Exit(1); }
                return;
            }
            bool owned = false;
            using (var single = new Mutex(true, @"Local\CHKUniversalControlNative", out owned))
            {
                if (!owned)
                {
                    MessageBox.Show("CHK SERVEUR PC est déjà lancé sur ce PC. Clique sur son icône près de l'horloge Windows.",
                        "CHK SERVEUR PC", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    return;
                }
                // GitHub requires modern TLS; retain standard Windows certificate validation.
                ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new MainPanel());
            }
        }
    }

    sealed class MainPanel : Form
    {
        const string Version = "1.1.10";
        static readonly string Root = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "CHKUniversalControl");
        static string ActiveVersion = Version;
        static string Runtime { get { return Path.Combine(Root, "runtime-v" + ActiveVersion); } }
        static readonly string BaseRuntime = Path.Combine(Root, "runtime-v" + Version);
        static readonly string ActiveFile = Path.Combine(Root, "active-runtime.txt");
        static readonly string AutoOff = Path.Combine(Root, "auto-update.disabled");
        static readonly string FailedFile = Path.Combine(Root, "failed-runtime.txt");
        static readonly object EngineLock = new object();
        static readonly Regex ReleaseVersion = new Regex(@"^[0-9]+\.[0-9]+\.[0-9]+$");
        static readonly string SettingsFile = Path.Combine(Root, "settings.json");
        static readonly string LogFile = Path.Combine(Root, "universal-diagnostic.log");
        static string NodeFile { get { return Path.Combine(BaseRuntime, "node.exe"); } }
        static readonly string BridgeFile = Path.Combine(BaseRuntime, "tailscale-bridge.exe");
        static string ServerFile { get { return Path.Combine(Runtime, "src", "server.mjs"); } }
        static readonly string ChatURL = "http://127.0.0.1:8787/chat";

        readonly object sync = new object();
        readonly JavaScriptSerializer serializer = new JavaScriptSerializer();
        readonly Label status = new Label();
        readonly Label domain = new Label();
        readonly TextBox diagnostics = new TextBox();
        readonly Button authorize = new Button();
        readonly TextBox authLinkField = new TextBox();
        readonly Button copy = new Button();
        readonly NotifyIcon tray = new NotifyIcon();
        readonly System.Windows.Forms.Timer tick = new System.Windows.Forms.Timer();
        Process node;
        Process bridge;
        string authUrl = "";
        string publicUrl = "";
        string nodeBaseUrl = "";
        bool busy = false;
        volatile bool exiting = false;
        volatile bool ready = false;
        DateTime nextCheck = DateTime.UtcNow.AddMinutes(2), nextRecovery=DateTime.MinValue;
        readonly Label updateInfo = new Label();
        readonly CheckBox autoUpdate = new CheckBox();
        string lastBridgeError = "";

        public MainPanel()
        {
            Text = "CHK SERVEUR PC UNIVERSEL - Version " + Version;
            Icon = SystemIcons.Application;
            BackColor = Color.FromArgb(13, 23, 40);
            ForeColor = Color.White;
            Font = new Font("Segoe UI", 10F);
            AutoScaleMode = AutoScaleMode.Dpi;
            var work = Screen.FromPoint(System.Windows.Forms.Cursor.Position).WorkingArea;
            ClientSize = new Size(Math.Min(730, Math.Max(400, work.Width - 50)), Math.Min(650, Math.Max(280, work.Height - 80)));
            MinimumSize = new Size(420, 300);
            StartPosition = FormStartPosition.CenterScreen;

            var heading = new Label { Text = "CHK SERVEUR PC UNIVERSEL", Left = 22, Top = 12,
                Width = 630, Height = 38, Font = new Font("Segoe UI", 18F, FontStyle.Bold),
                ForeColor = Color.FromArgb(100, 210, 250) };
            Controls.Add(heading);
            var detail = new Label { Text = "Serveur universel sur ton PC. Connecteurs et applications indépendants.\nSans Render ni Supabase.",
                Left = 24, Top = 50, Width = 610, Height = 42, ForeColor = Color.LightGray };
            Controls.Add(detail);

            status.Left = 25; status.Top = 93; status.Width = 610; status.Height = 45;
            status.Text = "Préparation du serveur...";
            Controls.Add(status);
            domain.Left = 25; domain.Top = 140; domain.Width = 610; domain.Height = 43;
            domain.Text = "HTTPS public : en attente d'autorisation de la nouvelle identité Tailscale";
            domain.ForeColor = Color.FromArgb(160, 210, 250);
            Controls.Add(domain);

            var startButton = new Button { Text = "INSTALLER / DÉMARRER" };
            SetupButton(startButton, 232, delegate { StartAsync(); });
            startButton.Width = 300;
            var checkUpdate = new Button { Text = "VÉRIFIER LES MISES À JOUR" };
            SetupButton(checkUpdate, 185, delegate { QueueMaintenance(true); });
            checkUpdate.Left = 335; checkUpdate.Width = 310;
            authorize.Text = "OUVRIR L'AUTORISATION TAILSCALE";
            SetupButton(authorize, 232, delegate {
                string url; lock (sync) { url = authUrl; }
                if (!String.IsNullOrEmpty(url)) {
                    try { Clipboard.SetText(url); } catch { }
                    OpenBrowser(url);
                    UpdateStatus("Lien Tailscale ouvert dans Chrome et copié pour un collage manuel.");
                } else {
                    MessageBox.Show(this,
                        "Le serveur cherche encore son lien d'autorisation Tailscale. " +
                        "La zone juste en dessous affichera le lien dès qu'il sera disponible. " +
                        "Si le tunnel s'arrête, clique sur VOIR LES ERREURS ET LE DIAGNOSTIC.",
                        "CHK SERVEUR PC UNIVERSEL", MessageBoxButtons.OK, MessageBoxIcon.Information);
                }
            });
            // No permanently disabled primary action: tell the user explicitly
            // when Tailscale is still preparing its real authorization URL.
            authorize.Left = 335; authorize.Width = 310;
            authorize.Enabled = true;
            authLinkField.Left = 25; authLinkField.Top = 280;
            authLinkField.Width = 620; authLinkField.Height = 30;
            authLinkField.ReadOnly = true;
            authLinkField.ShortcutsEnabled = true;
            authLinkField.BackColor = Color.FromArgb(18, 35, 54);
            authLinkField.ForeColor = Color.White;
            authLinkField.Text = "Lien Tailscale : en cours de génération...";
            authLinkField.Click += delegate {
                string url; lock(sync) { url = authUrl; }
                if (!String.IsNullOrEmpty(url)) {
                    authLinkField.SelectAll();
                    try { Clipboard.SetText(url); } catch { }
                }
            };
            Controls.Add(authLinkField);

            var dashboardButton = MakeButton("TABLEAU DE BORD", 185, delegate { OpenBrowser(ChatURL); });
            dashboardButton.Width = 300;
            copy.Text = "COPIER MON LIEN MCP CHATGPT";
            SetupButton(copy, 318, delegate {
                string url; lock (sync) { url = publicUrl; }
                if (String.IsNullOrEmpty(url)) MessageBox.Show("Valide d'abord le nouveau serveur dans Tailscale.", "CHK Universal");
                else Clipboard.SetText(url + "/mcp");
            });
            copy.Width = 300;
            copy.Enabled = false;
            var passwordButton = MakeButton("COPIER MOT DE PASSE ADMIN", 318, delegate {
                try {
                    var cfg = Config();
                    Clipboard.SetText(Convert.ToString(cfg["admin_password"]));
                    UpdateStatus("Mot de passe copié. Utilise-le uniquement dans la page d'autorisation CHK.");
                } catch (Exception e) { ShowError(e); }
            });

            passwordButton.Left = 335; passwordButton.Width = 310;
            var diagButton = MakeButton("VOIR LES ERREURS ET LE DIAGNOSTIC", 366, delegate {
                try {
                    if (!File.Exists(LogFile)) {
                        diagnostics.Text = "Aucune erreur enregistrée.";
                        return;
                    }
                    string text = File.ReadAllText(LogFile, Encoding.UTF8);
                    if (text.Length > 15000) text = text.Substring(text.Length - 15000);
                    diagnostics.Text = Regex.Replace(text, @"\b[a-f0-9]{64}\b", "[CLE MASQUEE]", RegexOptions.IgnoreCase);
                    diagnostics.SelectionStart = diagnostics.TextLength;
                    diagnostics.ScrollToCaret();
                } catch (Exception e) { ShowError(e); }
            });
            diagButton.Width = 300;
            diagnostics.Left = 22; diagnostics.Top = 456; diagnostics.Width = 625;
            diagnostics.Height = 140; diagnostics.Multiline = true;
            diagnostics.ReadOnly = true; diagnostics.ScrollBars = ScrollBars.Vertical;
            diagnostics.BackColor = Color.FromArgb(18, 35, 54);
            diagnostics.ForeColor = Color.LightGray;
            diagnostics.Text = "Les erreurs et les étapes de démarrage s'affichent ici.";
            Controls.Add(diagnostics);
            autoUpdate.Text="Mises à jour automatiques du moteur";autoUpdate.Left=335;autoUpdate.Top=370;autoUpdate.Width=310;autoUpdate.Height=34;autoUpdate.Checked=!File.Exists(AutoOff);
            autoUpdate.CheckedChanged+=delegate {try{if(autoUpdate.Checked){if(File.Exists(AutoOff))File.Delete(AutoOff);nextCheck=DateTime.UtcNow;}else File.WriteAllText(AutoOff,"disabled");}catch(Exception e){ShowError(e);}};Controls.Add(autoUpdate);
            
            updateInfo.Left=25;updateInfo.Top=413;updateInfo.Width=620;updateInfo.Height=40;updateInfo.Text="Moteur dynamique · GitHub Releases";Controls.Add(updateInfo);

            // Keep every command reachable even on a small or high-DPI display.
            var scrollHost = new Panel { Dock = DockStyle.Fill, AutoScroll = true, BackColor = BackColor };
            var contentPanel = new Panel { Size = new Size(670, 612), BackColor = BackColor };
            while (Controls.Count > 0) { var control = Controls[0]; Controls.Remove(control); contentPanel.Controls.Add(control); }
            scrollHost.Controls.Add(contentPanel); Controls.Add(scrollHost);
            scrollHost.AutoScrollMinSize = contentPanel.Size;
            EventHandler centerContent = delegate { contentPanel.Left = Math.Max(0, (scrollHost.ClientSize.Width - contentPanel.Width) / 2) + scrollHost.AutoScrollPosition.X; };
            scrollHost.Resize += centerContent; centerContent(this, EventArgs.Empty);

            tray.Icon = SystemIcons.Application;
            tray.Text = "CHK SERVEUR PC - MCP universel";
            tray.Visible = true;
            var menu = new ContextMenuStrip();
            menu.Items.Add("Ouvrir le tableau de bord", null, delegate { OpenBrowser(ChatURL); });
            menu.Items.Add("Ouvrir la fenêtre", null, delegate { ShowWindow(); });
            menu.Items.Add("Vérifier les mises à jour", null, delegate { ShowWindow(); QueueMaintenance(true); });
            menu.Items.Add("Quitter et arrêter mon serveur universel", null, delegate {
                exiting = true; tray.Visible = false;
                StopChildren();
                Application.Exit();
            });
            tray.ContextMenuStrip = menu;
            tray.DoubleClick += delegate { ShowWindow(); };
            FormClosing += delegate(object sender, FormClosingEventArgs e) {
                if (!exiting && e.CloseReason == CloseReason.UserClosing) {
                    // Never make the window unexpectedly disappear during login.
                    e.Cancel = true;
                    WindowState = FormWindowState.Normal;
                    ShowInTaskbar = true;
                    Activate();
                    UpdateStatus("La fenêtre reste ouverte. Pour quitter : icône près de l'horloge Windows > Quitter.");
                } else {
                    tick.Stop(); tray.Visible = false;
                    StopChildren();
                }
            };
            Shown += delegate { StartAsync(); };
            tick.Interval = 5000;
            tick.Tick += delegate {
                lock(sync) {
                    // Leave authorization usable, including while the URL is loading.
                    authorize.Enabled = String.IsNullOrEmpty(publicUrl);
                    copy.Enabled = !String.IsNullOrEmpty(publicUrl);
                }
            };
            tick.Tick += delegate { QueueMaintenance(false); };
            tick.Start();
        }

        void SetupButton(Button button, int top, EventHandler action) {
            button.Left = 25; button.Top = top;
            button.Width = 620; button.Height = 42;
            button.BackColor = Color.FromArgb(29, 91, 163);
            button.ForeColor = Color.White;
            button.FlatStyle = FlatStyle.Flat;
            button.FlatAppearance.BorderColor = Color.FromArgb(67, 126, 189);
            button.Font = new Font("Segoe UI", 9F, FontStyle.Bold);
            button.Click += action;
            Controls.Add(button);
        }
        Button MakeButton(string label, int top, EventHandler action) {
            var b = new Button { Text = label };
            SetupButton(b, top, action);
            return b;
        }
        void ShowWindow() {
            if (InvokeRequired) { BeginInvoke((Action)ShowWindow); return; }
            Show(); ShowInTaskbar = true; WindowState = FormWindowState.Normal; Activate();
        }
        void UpdateStatus(string text) {
            Log("STATUS " + text);
            if (!IsDisposed && IsHandleCreated) BeginInvoke((Action)delegate {
                status.Text = text;
                diagnostics.AppendText(Environment.NewLine + DateTime.Now.ToString("HH:mm:ss") + " - " + text);
            });
        }
        static void Log(string message) {
            try {
                Directory.CreateDirectory(Root);
                var redacted = Regex.Replace(message, @"\b[a-f0-9]{64}\b", "[CLE MASQUEE]", RegexOptions.IgnoreCase);
                File.AppendAllText(LogFile, DateTime.Now.ToString("s") + " " + redacted + Environment.NewLine);
            } catch { }
        }
        void ShowError(Exception error) {
            Log(error.ToString());
            UpdateStatus("ERREUR : " + error.Message);
            if (!IsDisposed && IsHandleCreated)
                BeginInvoke((Action)delegate { ShowWindow(); });
        }
        static string RandomSecret(int size) {
            var bytes = new byte[size];
            using(var rng = RandomNumberGenerator.Create()) rng.GetBytes(bytes);
            return BitConverter.ToString(bytes).Replace("-", "").ToLowerInvariant();
        }
        Dictionary<string, object> Config() {
            Directory.CreateDirectory(Root);
            if (File.Exists(SettingsFile)) {
                var old = serializer.DeserializeObject(File.ReadAllText(SettingsFile, Encoding.UTF8)) as Dictionary<string, object>;
                if (old == null || !old.ContainsKey("admin_password") || !old.ContainsKey("jwt_secret") ||
                    Convert.ToString(old["admin_password"]).Length < 16 || Convert.ToString(old["jwt_secret"]).Length < 32)
                    throw new Exception("Configuration existante invalide. Elle n'a pas été effacée.");
                return old;
            }
            var cfg = new Dictionary<string, object>();
            cfg["admin_password"] = RandomSecret(24);
            cfg["jwt_secret"] = RandomSecret(32);
            var path = SettingsFile + ".new";
            File.WriteAllText(path, serializer.Serialize(cfg), new UTF8Encoding(false));
            if (File.Exists(SettingsFile)) { File.Delete(path); return Config(); }
            File.Move(path, SettingsFile);
            return cfg;
        }
        void PersistPublicUrl(string url) {
            try {
                var cfg = Config();
                if (Convert.ToString(cfg.ContainsKey("public_url") ? cfg["public_url"] : "") == url) return;
                cfg["public_url"] = url;
                var temp = SettingsFile + ".new";
                File.WriteAllText(temp, serializer.Serialize(cfg), new UTF8Encoding(false));
                File.Replace(temp, SettingsFile, SettingsFile + ".backup");
            } catch (UnauthorizedAccessException e) {
                // Do not interrupt a working Funnel because Windows denied the
                // optional URL cache write; the same address exists in memory.
                Log("OPTIONAL_PUBLIC_URL_PERSIST_DENIED " + e.ToString());
                UpdateStatus("HTTPS actif ; sauvegarde du lien bloquée par Windows. Configuration existante préservée.");
            } catch (IOException e) {
                Log("OPTIONAL_PUBLIC_URL_PERSIST_IO " + e.ToString());
                UpdateStatus("HTTPS actif ; écriture du lien impossible. Configuration existante conservée.");
            }
        }
        static void InstallResources() {
            Directory.CreateDirectory(BaseRuntime);
            string stableBridge = Path.Combine(Root, "runtime-v0.6.0", "tailscale-bridge.exe");
            string oauthScript = Path.Combine(BaseRuntime, "public", "oauth-login.js");
            bool oldBridgeAvailable = File.Exists(stableBridge);
            if (!File.Exists(NodeFile) || (!File.Exists(BridgeFile) && !oldBridgeAvailable) ||
                !File.Exists(Path.Combine(BaseRuntime,"src","server.mjs")) || !File.Exists(oauthScript)) {
                using (var resource = Assembly.GetExecutingAssembly().GetManifestResourceStream("chk.runtime")) {
                    if (resource == null) throw new Exception("Le package Windows ne contient pas les programmes nécessaires.");
                    using(var zip = new ZipArchive(resource, ZipArchiveMode.Read)) {
                        foreach (var entry in zip.Entries) {
                            if (String.IsNullOrEmpty(entry.Name)) continue;
                            // Windows may deny a NEW Tailscale executable while
                            // the user's 0.6.0 binary already runs correctly.
                            // Never replace that known-good binary during upgrade.
                            if (oldBridgeAvailable && entry.Name.Equals("tailscale-bridge.exe", StringComparison.OrdinalIgnoreCase)) continue;
                            var path = Path.GetFullPath(Path.Combine(BaseRuntime, entry.FullName.Replace('/', Path.DirectorySeparatorChar)));
                            if (!path.StartsWith(Path.GetFullPath(BaseRuntime) + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
                                throw new Exception("Archive invalide : chemin interdit.");
                            Directory.CreateDirectory(Path.GetDirectoryName(path));
                            entry.ExtractToFile(path, true);
                        }
                    }
                }
            }
            if (!File.Exists(NodeFile) || (!File.Exists(BridgeFile) && !oldBridgeAvailable) ||
                !File.Exists(ServerFile) || !File.Exists(oauthScript))
                throw new Exception("Installation incomplète : Node, tunnel stable v0.6 ou scripts OAuth/MCP introuvables.");
        }

        void StartAsync() {
            lock(sync) { if(busy) return; busy = true; }
            ThreadPool.QueueUserWorkItem(delegate {
                try {
                    UpdateStatus("Installation du serveur sur ton ordinateur (sans modifier PC-SALON)...");
                    Config();
                    InstallResources();
                    LoadActive();
                    RecoverPreviousRuntime();
                    try{StartNode(false);}catch{if(ActiveVersion==Version)throw;StopOwnedNode();ActiveVersion=Version;SaveActive();StartNode(false);}
                    StartBridge();
                    ready=true;
                    // Autostart is optional: security software can deny copying a new
                    // unsigned EXE or updating the registry. Neither failure should
                    // take down the already-running, healthy local MCP server.
                    try { SaveStartup(); }
                    catch (Exception e) {
                        Log("AUTO_START_OPTIONAL_FAILED " + e.ToString());
                        UpdateStatus("Serveur actif. Démarrage automatique Windows non installé : " + e.Message);
                    }
                    UpdateStatus("MCP local actif. Tunnel existant conservé, aucune nouvelle identité Tailscale nécessaire.");
                } catch(Exception e) { ShowError(e); }
                finally { lock(sync) { busy = false; } }
            });
        }

        bool LocalCompatible() {
            try {
                var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:8787/health");
                req.Timeout = 1000;
                using(var response=req.GetResponse())
                using(var reader = new StreamReader(response.GetResponseStream())) {
                    var health = serializer.Deserialize<Dictionary<string,object>>(reader.ReadToEnd());
                    return health.ContainsKey("version") && Convert.ToString(health["version"]) == ActiveVersion
                        && health.ContainsKey("browser_protocol") && Convert.ToInt32(health["browser_protocol"]) >= 2;
                }
            } catch { return false; }
        }
        bool LocalHealthy() {
            try {
                var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:8787/health");
                req.Timeout = 700;
                using(var response=req.GetResponse())
                using(var reader = new StreamReader(response.GetResponseStream()))
                    return reader.ReadToEnd().Contains("CHK Universal Control");
            } catch { return false; }
        }

        // Inspect the actual IPv4 listening PID. Never kill every node.exe or
        // stop the system Tailscale service. Only our own versioned runtime is eligible.
        [DllImport("iphlpapi.dll", SetLastError = true)]
        static extern uint GetExtendedTcpTable(IntPtr table, ref int size, bool order, int family, int tableClass, uint reserved);
        static int ListenerPid(int port) {
            int size = 0;
            uint rc = GetExtendedTcpTable(IntPtr.Zero, ref size, false, 2, 3, 0);
            if (rc != 122 || size < 4 || size > 16*1024*1024)
                throw new Exception("Impossible d'identifier le processus du port local.");
            IntPtr buffer = Marshal.AllocHGlobal(size);
            try {
                rc = GetExtendedTcpTable(buffer, ref size, false, 2, 3, 0);
                if(rc != 0) throw new Exception("Impossible de lire les ports Windows.");
                int count = Marshal.ReadInt32(buffer);
                if(count < 0 || count > (size-4)/24) throw new Exception("Table des ports Windows invalide.");
                int pid = 0;
                for(int i=0;i<count;i++) {
                    int offset=4+i*24;
                    int raw=Marshal.ReadInt32(buffer,offset+8);
                    int number=((raw&255)<<8)|((raw>>8)&255);
                    if(number!=port) continue;
                    int candidate=Marshal.ReadInt32(buffer,offset+20);
                    if(pid!=0 && pid!=candidate) throw new Exception("Plusieurs processus utilisent le port local.");
                    pid=candidate;
                }
                return pid;
            } finally { Marshal.FreeHGlobal(buffer); }
        }
        static bool IsOwnRuntimeBinary(string root, string executable, string name) {
            if(String.IsNullOrEmpty(executable))return false;
            var dir=Path.GetDirectoryName(Path.GetFullPath(executable));
            if(!String.Equals(Path.GetFileName(executable),name,StringComparison.OrdinalIgnoreCase))return false;
            if(!String.Equals(Path.GetDirectoryName(dir),Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar),StringComparison.OrdinalIgnoreCase))return false;
            return Regex.IsMatch(Path.GetFileName(dir),@"^runtime-v[0-9]+\.[0-9]+\.[0-9]+$",RegexOptions.IgnoreCase);
        }
        void RecoverPreviousRuntime() {
            if(!LocalHealthy() || LocalCompatible())return;
            int pid=ListenerPid(8787);
            if(pid<=0)throw new Exception("Ancien serveur détecté mais PID introuvable. Aucun processus arrêté.");
            using(var old=Process.GetProcessById(pid)) {
                string executable=old.MainModule.FileName;
                if(!IsOwnRuntimeBinary(Root,executable,"node.exe"))
                    throw new Exception("Le port 8787 appartient à un processus non reconnu. Aucun arrêt automatique.");
                // Refuse to replace a newer or unrecognized version.
                System.Version previous;
                var label=Path.GetFileName(Path.GetDirectoryName(executable)).Substring("runtime-v".Length);
                if(!System.Version.TryParse(label,out previous) || previous.CompareTo(new System.Version(ActiveVersion))>=0)
                    throw new Exception("Version existante non remplaçable automatiquement.");
                var confirmation=(DialogResult)Invoke((Func<DialogResult>)delegate {
                    return MessageBox.Show(this,"Ancien moteur CHK "+label+" encore actif. Le remplacer par "+Version+" ?\n\nLes dossiers, comptes et clés Tailscale sont conservés. Les commandes en cours peuvent être interrompues.",
                        "Mise à niveau CHK",MessageBoxButtons.YesNo,MessageBoxIcon.Question);
                });
                if(confirmation!=DialogResult.Yes)throw new Exception("Mise à niveau annulée. Ancien serveur conservé.");
                if(ListenerPid(8787)!=pid || !LocalHealthy() || LocalCompatible())
                    throw new Exception("Le processus a changé. Relance la mise à niveau.");
                UpdateStatus("Arrêt ciblé de l'ancien moteur CHK (PID "+pid+").");
                old.Kill();
                if(!old.WaitForExit(10000))throw new Exception("L'ancien moteur ne s'est pas arrêté.");
            }
            for(int i=0;i<40 && ListenerPid(8787)!=0;i++)Thread.Sleep(250);
            if(ListenerPid(8787)!=0)throw new Exception("Le port 8787 est encore occupé. Aucun autre processus arrêté.");
            // Stop only the companion tunnel in this same installation root;
            // never delete its data or touch the PC-SALON Tailscale service.
            foreach(var p in Process.GetProcessesByName("tailscale-bridge")) {
                using(p) {
                    string exe;
                    try{exe=p.MainModule.FileName;}catch{continue;}
                    if(!IsOwnRuntimeBinary(Root,exe,"tailscale-bridge.exe"))continue;
                    p.Kill();
                    if(!p.WaitForExit(10000))throw new Exception("Ancien tunnel CHK encore actif.");
                }
            }
            string data=Path.Combine(Root,"data","server.json");
            if(File.Exists(data)) {
                string backup=Path.Combine(Root,"data","server.before-"+Version+"-"+DateTime.UtcNow.ToString("yyyyMMddHHmmssfff")+".json");
                File.Copy(data,backup,false);
                UpdateStatus("Sauvegarde locale créée ; associations et identité Tailscale conservées.");
            }
            UpdateStatus("Ancien moteur arrêté. Installation de la version "+Version+".");
        }

        void StartNode(bool restart) { lock(EngineLock){StartNodeCore(restart);} }
        void StartNodeCore(bool restart) {
            if (restart) {
                // Do not try starting a second Node process if an older launcher
                // already owns port 8787. It would fail to bind the same port.
                if (node == null && LocalHealthy()) {
                    if(!LocalCompatible()) throw new Exception("Ancien serveur encore actif sur 8787. Quitte l'ancien CHK SERVEUR PC depuis son icône près de l'horloge, puis relance cette version. Les données et l'association sont conservées.");
                    UpdateStatus("Moteur compatible " + Version + " déjà actif.");
                    return;
                }
                if (IsProcessRunning(node)) {
                    try { node.Kill(); node.WaitForExit(3000); } catch { }
                }
            } else if (LocalHealthy()) {
                if(!LocalCompatible()) throw new Exception("Ancien serveur encore actif sur 8787. Quitte l'ancien CHK SERVEUR PC depuis son icône près de l'horloge, puis relance cette version. Les données et l'association sont conservées.");
                var saved = Config();
                nodeBaseUrl = Convert.ToString(saved.ContainsKey("public_url") ? saved["public_url"] : "http://localhost:8787");
                UpdateStatus("Serveur local 8787 déjà accessible. Je conserve ses données et son processus.");
                return;
            }
            var cfg = Config();
            string baseUrl = Convert.ToString(cfg.ContainsKey("public_url") ? cfg["public_url"] : "http://localhost:8787");
            nodeBaseUrl = baseUrl;
            var start = new ProcessStartInfo(NodeFile, "\"" + ServerFile + "\"") {
                UseShellExecute = false, CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden,
                WorkingDirectory = Runtime, RedirectStandardOutput = true, RedirectStandardError = true
            };
            start.EnvironmentVariables["HOST"] = "127.0.0.1";
            start.EnvironmentVariables["PORT"] = "8787";
            start.EnvironmentVariables["PUBLIC_BASE_URL"] = baseUrl;
            start.EnvironmentVariables["ADMIN_PASSWORD"] = Convert.ToString(cfg["admin_password"]);
            start.EnvironmentVariables["JWT_SECRET"] = Convert.ToString(cfg["jwt_secret"]);
            start.EnvironmentVariables["DATA_FILE"] = Path.Combine(Root, "data", "server.json");
            start.EnvironmentVariables["OLLAMA_URL"] = "";
            node = new Process { StartInfo = start, EnableRaisingEvents = true };
            node.OutputDataReceived += delegate(object _, DataReceivedEventArgs e) { if (e.Data != null) Log("NODE " + e.Data); };
            node.ErrorDataReceived += delegate(object _, DataReceivedEventArgs e) { if (e.Data != null) Log("NODE " + e.Data); };
            if (!node.Start()) throw new Exception("Windows refuse d'ouvrir Node MCP.");
            node.BeginOutputReadLine(); node.BeginErrorReadLine();
            for (int i=0;i<40;i++) {
                if(LocalCompatible()) { UpdateStatus("MCP universel " + ActiveVersion + " actif (127.0.0.1:8787)"); return; }
                if(node.HasExited) throw new Exception("Le moteur Node s'est fermé : voir diagnostic.log.");
                Thread.Sleep(250);
            }
            throw new Exception("Le MCP local n'a pas répondu après démarrage.");
        }

        // A Process instance for which Process.Start failed has no OS process attached.
        // HasExited throws InvalidOperationException in that state. Never retain it.
        static bool IsProcessRunning(Process process)
        {
            if (process == null) return false;
            try { return !process.HasExited; }
            catch (InvalidOperationException) { return false; }
            catch (Win32Exception) { return false; }
        }
        void StartBridge()
        {
            if (IsProcessRunning(bridge)) return;
            // A previous version's verified bridge works and uses the same
            // persistent tsnet identity. Reuse it when present instead of
            // triggering a second download/security scan or new Tailscale node.
            string workingBridge = Path.Combine(Root, "runtime-v0.6.0", "tailscale-bridge.exe");
            string[] binaries = File.Exists(workingBridge) && 
                !String.Equals(workingBridge, BridgeFile, StringComparison.OrdinalIgnoreCase)
                    ? new[] { workingBridge, BridgeFile }
                    : new[] { BridgeFile };
            var failures = new List<string>();
            lock (sync) { lastBridgeError = ""; authUrl = ""; }
            bridge = null;
            foreach (var path in binaries)
            {
                var info = new ProcessStartInfo(path, "") {
                    UseShellExecute = false, CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden,
                    WorkingDirectory = Path.GetDirectoryName(path),
                    RedirectStandardOutput = true, RedirectStandardError = true
                };
                info.EnvironmentVariables["CHK_UNIVERSAL_HOME"] = Root;
                var candidate = new Process { StartInfo = info, EnableRaisingEvents = true };
                try
                {
                    if (!candidate.Start()) throw new InvalidOperationException("Process.Start a refusé le lancement.");
                    // Only retain a process that Windows actually started.
                    bridge = candidate;
                    bridge.OutputDataReceived += delegate(object _, DataReceivedEventArgs e) {
                        if (e.Data != null) ProcessBridgeLog(e.Data);
                    };
                    bridge.ErrorDataReceived += delegate(object _, DataReceivedEventArgs e) {
                        if (e.Data != null) ProcessBridgeLog(e.Data);
                    };
                    var launchedBridge = bridge;
                    bridge.Exited += delegate {
                        Thread.Sleep(300);
                        string reason;
                        lock (sync) { reason = lastBridgeError; }
                        int code;
                        try { code = launchedBridge.ExitCode; } catch { code = -1; }
                        var detail = "Le tunnel Tailscale s'est arrêté (code " + code + ")" +
                            (String.IsNullOrEmpty(reason) ? ". Ouvre le diagnostic." : " : " + reason);
                        Log(detail);
                        UpdateStatus(detail);
                    };
                    bridge.BeginOutputReadLine();
                    bridge.BeginErrorReadLine();
                    UpdateStatus(String.Equals(path, workingBridge, StringComparison.OrdinalIgnoreCase) ?
                        "Tunnel Tailscale éprouvé de la version 0.6.0 relancé ; identité conservée." :
                        "Tunnel Tailscale lancé ; identité existante conservée.");
                    return;
                }
                catch (Exception e)
                {
                    string message = Path.GetFileName(path) + " : " + e.Message;
                    Log("BRIDGE_LAUNCH_FAILED " + path + " " + e.ToString());
                    failures.Add(message);
                    try { if (candidate.StartInfo != null) candidate.Dispose(); } catch {}
                    bridge = null;
                }
            }
            throw new InvalidOperationException(
                "Windows refuse le moteur Tailscale. " + String.Join(" / ", failures.ToArray()) +
                ". La version 0.6.0 fonctionne : ne supprime pas ses dossiers ni ses clés. " +
                "Regarde la sécurité du fichier dans Windows/Avast CyberCapture.");
        }
        
        void ProcessBridgeLog(string text) {
            Log("TSNET " + text);
            if (text.StartsWith("STORAGE_READY=")) {
                UpdateStatus("Dossiers Tailscale Windows préparés, clés existantes conservées.");
            }
            if (text.StartsWith("FILE_PROBE_OK=")) {
                UpdateStatus("Dossier Tailscale vérifié : écriture Windows testée.");
            }
            if (text.StartsWith("FILE_PROBE_FAILED=")) {
                UpdateStatus("Ancien dossier Tailscale inaccessible : recherche d'un dossier sûr.");
            }
            if (text.StartsWith("STATE=awaiting_tailscale_authorization")) {
                UpdateStatus("Nouveau serveur Tailscale en préparation. Une autorisation peut être nécessaire.");
            }
            if (text.StartsWith("STATE=tailscale_authenticated")) {
                UpdateStatus("Nouvelle identité Tailscale authentifiée. Ouverture HTTPS 443...");
            }
            if (text.Contains("TAILSCALE_STORAGE_FAILED") || text.Contains("TAILSCALE_START_FAILED") || text.Contains("TAILSCALE_LOGIN_FAILED") ||
                text.Contains("TAILSCALE_DNS_NOT_READY") || text.Contains("FUNNEL_443_FAILED") ||
                text.Contains("FUNNEL_HTTP_FAILED") || text.Contains("TAILSCALE_INVALID_DOMAIN") ||
                text.Contains("panic:") || text.Contains("fatal error:")) {
                lock (sync) { lastBridgeError = text.Length > 300 ? text.Substring(0, 300) : text; }
                UpdateStatus("Diagnostic du tunnel : " + text);
            }
            var auth = Regex.Match(text, @"https://login\.tailscale\.com/[A-Za-z0-9/_?=.-]+");
            if (auth.Success) {
                string foundURL = auth.Value;
                bool newlyAvailable;
                lock(sync) {
                    newlyAvailable = authUrl != foundURL;
                    authUrl = foundURL;
                }
                if (newlyAvailable) {
                    UpdateStatus("Lien d'autorisation Tailscale reçu. Clique sur OUVRIR L'AUTORISATION.");
                    if (!IsDisposed && IsHandleCreated) BeginInvoke((Action)delegate {
                        authorize.Enabled = true;
                        authorize.Text = "CLIQUE ICI POUR AUTORISER TAILSCALE";
                        authLinkField.Text = foundURL;
                        domain.Text = "Autorisation prête. Clique sur le bouton bleu ou copie le lien ci-dessous.";
                        ShowWindow();
                    });
                }
            }
            if (!text.StartsWith("PUBLIC_HTTPS=https://")) return;
            var value = text.Substring("PUBLIC_HTTPS=".Length).Trim();
            if (!Regex.IsMatch(value, @"^https://[a-z0-9.-]+\.ts\.net$")) return;
            ThreadPool.QueueUserWorkItem(delegate {
                try {
                    lock(sync) { publicUrl = value; authUrl = ""; }
                    PersistPublicUrl(value);
                    if (nodeBaseUrl != value) StartNode(true);
                    UpdateStatus("HTTPS 443 du second nœud Tailscale disponible. Vérifie maintenant le lien dans ChatGPT.");
                    if (!IsDisposed && IsHandleCreated) BeginInvoke((Action)delegate {
                        domain.Text = "Adresse universelle : " + value + "/mcp";
                        copy.Enabled = true;
                        authorize.Text = "TAILSCALE AUTORISÉ";
                        authLinkField.Text = "Identité Tailscale authentifiée — lien privé non nécessaire.";
                        authorize.Enabled = false;
                    });
                } catch(Exception e) { ShowError(e); }
            });
        }
        static void LoadActive(){
            ActiveVersion=Version;
            try{if(File.Exists(ActiveFile)){string v=File.ReadAllText(ActiveFile).Trim();if(ReleaseVersion.IsMatch(v)&&new System.Version(v)>=new System.Version(Version)&&File.Exists(Path.Combine(Root,"runtime-v"+v,"src","server.mjs")))ActiveVersion=v;}}catch{}
        }
        static void SaveActive(){
            string tmp=ActiveFile+".new";File.WriteAllText(tmp,ActiveVersion,new UTF8Encoding(false));
            if(File.Exists(ActiveFile))File.Replace(tmp,ActiveFile,ActiveFile+".bak");else File.Move(tmp,ActiveFile);
        }
        void UpdateLabel(string s){
            Log("UPDATE "+s);
            if(!IsDisposed&&IsHandleCreated)BeginInvoke((Action)delegate{updateInfo.Text=s;status.Text=s;});
        }
        void StopOwnedNode(){
            if(IsProcessRunning(node)){node.Kill();if(!node.WaitForExit(10000))throw new Exception("Moteur CHK encore actif");}
            node=null;
            if(ListenerPid(8787)!=0)throw new Exception("Port occupé : aucun autre processus arrêté.");
        }
        sealed class UpdateClient : WebClient {
            protected override WebRequest GetWebRequest(Uri address){var r=base.GetWebRequest(address);r.Timeout=30000;var h=r as HttpWebRequest;if(h!=null){h.ReadWriteTimeout=30000;h.AllowAutoRedirect=true;}return r;}
        }
        static UpdateClient GitHubClient(){
            var c=new UpdateClient();c.Headers[HttpRequestHeader.UserAgent]="CHKUniversalControl/1.1";
            c.Headers[HttpRequestHeader.Accept]="application/vnd.github+json";return c;
        }
        Dictionary<string,object> ReadJson(string raw){return new JavaScriptSerializer().Deserialize<Dictionary<string,object>>(raw);}
        bool IsIdle(){
            try{
                using(var c=new UpdateClient()){
                    c.Headers[HttpRequestHeader.ContentType]="application/json";
                    string token=Convert.ToString(ReadJson(c.UploadString("http://127.0.0.1:8787/api/login","POST",serializer.Serialize(new Dictionary<string,object>{{"password",Config()["admin_password"]}})))["access_token"]);
                    c.Headers[HttpRequestHeader.Authorization]="Bearer "+token;
                    int count=Convert.ToInt32(ReadJson(c.DownloadString("http://127.0.0.1:8787/api/maintenance"))["active_jobs"]);
                    if(count>0)throw new Exception(count+" tâche(s) en file ou en cours ; consulte le tableau de bord.");
                    return true;
                }
            }catch(Exception e){throw new Exception("Contrôle avant mise à jour : "+e.Message,e);}
        }
        void QueueMaintenance(bool manual){
            if(!ready||exiting){if(manual)UpdateLabel("Démarre le serveur avant de rechercher une mise à jour.");return;}
            bool recover=!IsProcessRunning(node)&&!LocalHealthy()&&DateTime.UtcNow>=nextRecovery;
            bool check=manual||(!File.Exists(AutoOff)&&DateTime.UtcNow>=nextCheck);
            if(!recover&&!check)return;
            lock(sync){if(busy){if(manual)UpdateLabel("Une opération du serveur est déjà en cours.");return;}busy=true;}
            nextCheck=DateTime.UtcNow.AddMinutes(30);nextRecovery=DateTime.UtcNow.AddMinutes(1);
            ThreadPool.QueueUserWorkItem(delegate{
                try{lock(EngineLock){
                    if(exiting)return;
                    if(recover){UpdateLabel("Redémarrage du moteur CHK");StartNodeCore(false);}
                    if(check)CheckRuntimeUpdate();
                }}catch(Exception e){nextCheck=DateTime.UtcNow.AddMinutes(5);UpdateLabel("Maintenance : "+e.Message);}
                finally{lock(sync){busy=false;}}
            });
        }
        static string Sha256(string path){using(var h=SHA256.Create())using(var input=File.OpenRead(path))return BitConverter.ToString(h.ComputeHash(input)).Replace("-","").ToLowerInvariant();}
        static void ExtractRuntimeArchive(string zipPath,string stage){
                using(var zip=ZipFile.OpenRead(zipPath)){
                    long expanded=0;int count=0;
                    foreach(var entry in zip.Entries){
                        if(String.IsNullOrEmpty(entry.Name))continue;
                        string path=entry.FullName.Replace('\\','/');
                        if(!Regex.IsMatch(path,@"^(src/[A-Za-z0-9_.-]+\.(mjs|json|py)|public/[A-Za-z0-9_.-]+\.(js|html)|package\.json)$")||++count>500||(expanded+=entry.Length)>50000000)throw new Exception("Archive moteur invalide");
                        string dest=Path.Combine(stage,path.Replace('/',Path.DirectorySeparatorChar));Directory.CreateDirectory(Path.GetDirectoryName(dest));entry.ExtractToFile(dest,false);
                    }
                }
        }
        void CheckRuntimeUpdate(){
            if(exiting||!LocalCompatible()||!IsProcessRunning(node)){UpdateLabel("Moteur non contrôlé par ce lanceur : mise à jour reportée.");return;}
            UpdateLabel("Recherche d'une version du moteur…");
            const string repo="Chasmet/CHK-serveur-Universal-Control";
            Dictionary<string,object> release;
            using(var c=GitHubClient())release=ReadJson(c.DownloadString("https://api.github.com/repos/"+repo+"/releases/latest"));
            if(Convert.ToBoolean(release["draft"])||Convert.ToBoolean(release["prerelease"]))return;
            string tag=Convert.ToString(release["tag_name"]),prefix="chk-serveur-pc-v";
            if(!tag.StartsWith(prefix,StringComparison.Ordinal))throw new Exception("Tag de publication invalide");
            string version=tag.Substring(prefix.Length);
            if(!ReleaseVersion.IsMatch(version)||new System.Version(version)<=new System.Version(ActiveVersion)){UpdateLabel("Moteur "+ActiveVersion+" à jour.");return;}
            if(File.Exists(FailedFile)&&File.ReadAllText(FailedFile).Trim()==version){UpdateLabel("Version "+version+" écartée après échec ; ancienne version conservée.");return;}
            Dictionary<string,object> asset=null;
            foreach(object raw in (System.Collections.IEnumerable)release["assets"]){var a=raw as Dictionary<string,object>;if(a!=null&&Convert.ToString(a["name"])=="chk-runtime-v"+version+".zip")asset=a;}
            if(asset==null){UpdateLabel("Publication "+version+" sans module compatible : conservée.");return;}
            string expectedUrl="https://github.com/"+repo+"/releases/download/"+tag+"/chk-runtime-v"+version+".zip";
            string digest=asset.ContainsKey("digest")?Convert.ToString(asset["digest"]):"";
            long size=Convert.ToInt64(asset["size"]);
            if(Convert.ToString(asset["browser_download_url"])!=expectedUrl||!Regex.IsMatch(digest,@"^sha256:[a-f0-9]{64}$")||size<=0||size>25000000)throw new Exception("Module non vérifiable (URL, SHA-256 ou taille)");
            if(!IsIdle()){nextCheck=DateTime.UtcNow.AddMinutes(5);UpdateLabel("Mise à jour reportée : tâches en cours.");return;}
            string zipPath=Path.Combine(Root,"runtime-download-"+version+".zip"),stage=Path.Combine(Root,"runtime-v"+version+".staging"),target=Path.Combine(Root,"runtime-v"+version);
            try{
                using(var c=GitHubClient())c.DownloadFile(expectedUrl,zipPath);
                if(new FileInfo(zipPath).Length!=size||Sha256(zipPath)!=digest.Substring(7))throw new Exception("Empreinte SHA-256 incorrecte");
                if(Directory.Exists(stage))Directory.Delete(stage,true);Directory.CreateDirectory(stage);
                ExtractRuntimeArchive(zipPath,stage);
                var manifest=ReadJson(File.ReadAllText(Path.Combine(stage,"package.json")));
                if(Convert.ToString(manifest["version"])!=version||!File.Exists(Path.Combine(stage,"src","server.mjs"))||!File.Exists(Path.Combine(stage,"public","chat.html")))throw new Exception("Module incomplet ou version incorrecte");
                using(var p=Process.Start(new ProcessStartInfo(NodeFile,"--check \""+Path.Combine(stage,"src","server.mjs")+"\""){UseShellExecute=false,CreateNoWindow=true})){
                    if(!p.WaitForExit(15000)){p.Kill();throw new Exception("Validation syntaxique expirée");}if(p.ExitCode!=0)throw new Exception("Moteur invalide");
                }
                if(exiting||!IsIdle()){nextCheck=DateTime.UtcNow.AddMinutes(5);return;}
                if(Directory.Exists(target)){
                    // Only remove an inactive target of a strictly newer release, left by a prior interrupted staging operation.
                    if(new System.Version(version)<=new System.Version(ActiveVersion))throw new Exception("Version active protégée.");
                    Directory.Delete(target,true);
                }
                Directory.Move(stage,target);
                string previous=ActiveVersion;
                StopOwnedNode();
                string state=Path.Combine(Root,"data","server.json");
                try{
                    if(File.Exists(state))File.Copy(state,state+".before-"+version+"-"+DateTime.UtcNow.ToString("yyyyMMddHHmmssfff"),false);
                    ActiveVersion=version;StartNodeCore(false);SaveActive();UpdateLabel("Moteur "+version+" installé automatiquement.");
                }catch(Exception e){
                    StopOwnedNode();ActiveVersion=previous;SaveActive();File.WriteAllText(FailedFile,version);StartNodeCore(false);
                    throw new Exception("Retour automatique à "+previous+" : "+e.Message);
                }
            }finally{try{if(File.Exists(zipPath))File.Delete(zipPath);if(Directory.Exists(stage))Directory.Delete(stage,true);}catch{}}
        }
        void SaveStartup() {
            var target = Path.Combine(Root, "CHK-SERVEUR-PC-UNIVERSEL-v" + Version + ".exe");
            if (!File.Exists(target)) File.Copy(Assembly.GetExecutingAssembly().Location, target);
            using(var key = Registry.CurrentUser.CreateSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run"))
                key.SetValue("CHKUniversalControl", "\"" + target + "\"", RegistryValueKind.String);
        }
        void StopChildren() { ready=false;
            try { if (bridge != null && !bridge.HasExited) bridge.Kill(); } catch { }
            try { if (node != null && !node.HasExited) node.Kill(); } catch { }
        }
        static void OpenBrowser(string url) {
            var pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            var pf86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
            var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            var paths = new [] {
                Path.Combine(pf, "Google", "Chrome", "Application", "chrome.exe"),
                Path.Combine(pf86, "Google", "Chrome", "Application", "chrome.exe"),
                Path.Combine(local, "Google", "Chrome", "Application", "chrome.exe"),
                Path.Combine(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
                Path.Combine(pf86, "Microsoft", "Edge", "Application", "msedge.exe")
            };
            foreach(var exe in paths) {
                if(!File.Exists(exe))continue;
                try {
                    Process.Start(new ProcessStartInfo(exe, "\"" + url + "\"") { UseShellExecute=false });
                    return;
                } catch { }
            }
            try { Process.Start(new ProcessStartInfo(url) { UseShellExecute=true }); }
            catch { MessageBox.Show("Ouvre Chrome et colle ce lien : " + url, "CHK Universal", MessageBoxButtons.OK); }
        }
        public static void SelfTest() {
            using(var input = Assembly.GetExecutingAssembly().GetManifestResourceStream("chk.runtime")) {
                if (input == null) throw new Exception("Embedded runtime missing");
                using(var zip=new ZipArchive(input, ZipArchiveMode.Read)) {
                    if(zip.GetEntry("node.exe")==null || zip.GetEntry("tailscale-bridge.exe")==null ||
                        zip.GetEntry("src/server.mjs")==null || zip.GetEntry("src/godot.mjs")==null ||
                        zip.GetEntry("src/browser-capabilities.json")==null || zip.GetEntry("src/version.mjs")==null ||
                        zip.GetEntry("public/chat.html")==null || zip.GetEntry("public/oauth-login.js")==null)
                        throw new Exception("Missing required files in packaged Windows executable");
                    var manifestEntry=zip.GetEntry("package.json");
                    if(manifestEntry==null)throw new Exception("Missing embedded package.json");
                    using(var reader=new StreamReader(manifestEntry.Open())) {
                        var manifest=new JavaScriptSerializer().Deserialize<Dictionary<string,object>>(reader.ReadToEnd());
                        if(!manifest.ContainsKey("version") || Convert.ToString(manifest["version"])!=Version)
                            throw new Exception("Embedded runtime and launcher version mismatch");
                    }
                }
            }
            if(!IsOwnRuntimeBinary(Root,Path.Combine(Root,"runtime-v1.0.4","node.exe"),"node.exe") ||
               IsOwnRuntimeBinary(Root,Path.Combine(Root,"other","node.exe"),"node.exe") ||
               IsOwnRuntimeBinary(Root,Path.Combine(Root,"runtime-v1.0.4","other.exe"),"node.exe") ||
               IsOwnRuntimeBinary(Root,Path.Combine(Root+"-other","runtime-v1.0.4","node.exe"),"node.exe"))
                throw new Exception("Runtime ownership test failed");
            // Test the actual updater's restricted extraction, including traversal and forbidden binaries.
            string scratch=Path.Combine(Path.GetTempPath(),"chk-updater-test-"+Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(scratch);
            try{
                string good=Path.Combine(scratch,"good.zip"),bad=Path.Combine(scratch,"bad.zip"),binary=Path.Combine(scratch,"binary.zip");
                using(var zip=ZipFile.Open(good,ZipArchiveMode.Create)){
                    using(var o=new StreamWriter(zip.CreateEntry("src/server.mjs").Open()))o.Write("console.log('ok')");
                    using(var o=new StreamWriter(zip.CreateEntry("package.json").Open()))o.Write("{}");
                }
                string dest=Path.Combine(scratch,"good");Directory.CreateDirectory(dest);ExtractRuntimeArchive(good,dest);
                if(!File.Exists(Path.Combine(dest,"src","server.mjs")))throw new Exception("Updater valid archive test failed");
                foreach(string file in new[]{bad,binary}){
                    using(var zip=ZipFile.Open(file,ZipArchiveMode.Create)){
                        using(var o=new StreamWriter(zip.CreateEntry(file==bad?"../escape.mjs":"node.exe").Open()))o.Write("forbidden");
                    }
                    bool denied=false;
                    try{ExtractRuntimeArchive(file,dest);}catch{denied=true;}
                    if(!denied||File.Exists(Path.Combine(scratch,"escape.mjs")))throw new Exception("Updater archive security test failed");
                }
            }finally{Directory.Delete(scratch,true);}
            ListenerPid(8787); // Validate the Windows TCP PID API on the real executable.
            // Regression for the user's screenshot: Process.HasExited throws when
            // Process.Start was denied and no native process is associated.
            using(var neverStarted = new Process()) {
                if(IsProcessRunning(neverStarted))
                    throw new Exception("Unstarted Process incorrectly reported as running");
            }
        }
    }
}
