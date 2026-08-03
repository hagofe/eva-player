import ProLayout, {type ProLayoutProps} from '@ant-design/pro-layout'
import Page from './Container'
//
const config: ProLayoutProps = {
  // navTheme: 'dark',
  // primaryColor: '#1890ff',
  layout: 'top',
  contentWidth: 'Fixed',
  fixedHeader: true,
  fixSiderbar: true,
  logo: '/logo.png',
  // headerHeight: 48,
  menuRender: false,
  splitMenus: false,
  title: 'eva-player - 可插入动态元素的 MP4 动效播放器',
  headerRender: false,
  footerRender: () => (
    <div className="global-footer">
      <p>Released under the Apache-2.0 License.</p>
      <p>
        Based on{' '}
        <a href="https://github.com/yylive/YYEVA-Web" target="_blank" rel="noreferrer">
          YYEVA-Web
        </a>
        . Maintained at{' '}
        <a href="https://github.com/hagofe/eva-player" target="_blank" rel="noreferrer">
          hagofe/eva-player
        </a>
        .
      </p>
      <p className="site-info">
        Compile with{' '}
        <a href="https://empjs.dev/" target="_blank" rel="noreferrer">
          EMP v3.0
        </a>
      </p>
    </div>
  ),
}

const Layout = () => {
  return (
    <ProLayout {...config}>
      <Page />
    </ProLayout>
  )
}
export default Layout
